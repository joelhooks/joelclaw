"""Answered guest-call canary: dial our own Telnyx number as a guest call and prove the agent speaks.

Run it through canary-guest-call.sh, which leases the credentials. Off by default: without
--place-call it only prints the plan. It never takes a number: the destination is always our
own line (TELNYX_PHONE_NUMBER), so the inbound side is answered by our own synthetic-canary
agent and nobody else's phone rings.

How it proves speech: it dials into a fresh call-outbound-guest-canary-* room (the guest path
in main.py), joins that room as a hidden listener, and waits for audio with real energy on the
agent participant's track. Text the agent publishes on lk.transcription is kept as a second
witness. It reports the worker host the agent tagged itself with (joelclaw.worker_host) and the
agent identity (agent-<job id>, greppable in that worker's log), then deletes the room, which
hangs up both legs.

Exit codes: 0 the agent spoke; 1 it did not (or the call never connected); 2 bad setup.
"""

from __future__ import annotations

import argparse
import array
import asyncio
import json
import math
import os
import sys
import time
from dataclasses import dataclass, field

ROOM_PREFIX = "call-outbound-guest-canary-"
OUTBOUND_TRUNK_ID = "ST_KAQ9ZS6xW6Fo"
WORKER_HOST_ATTRIBUTE = "joelclaw.worker_host"
TRANSCRIPTION_TOPIC = "lk.transcription"
CANARY_SPEC = {
    "guest_name": "Canary",
    "guest_topic": "canary",
    "guest_opener": "Hi, this is ShitRat's guest call canary checking the line.",
    "guest_voicemail": "This is ShitRat's guest call canary. Goodbye.",
}
SPEECH_RMS = 300.0          # int16 RMS; silence and comfort noise sit far below
SPEECH_MIN_S = 0.3          # this much voiced audio counts as the agent speaking
DEFAULT_TIMEOUT_S = 75.0
MAX_CALL_S = 120


def build_request(own_number: str, room: str) -> dict:
    """The SIP dial request. The only destination it can carry is our own number."""
    if not own_number.startswith("+") or not own_number[1:].isdigit():
        raise ValueError("own number must be E.164")
    if not room.startswith(ROOM_PREFIX):
        raise ValueError(f"room must start with {ROOM_PREFIX}")
    return {
        "sip_trunk_id": OUTBOUND_TRUNK_ID,
        "sip_call_to": own_number,
        "room_name": room,
        "participant_identity": "guest",
        "participant_name": CANARY_SPEC["guest_name"],
        "participant_attributes": dict(CANARY_SPEC),
        "wait_until_answered": False,
        "ringing_timeout_s": 30,
        "max_call_duration_s": MAX_CALL_S,
    }


def frame_rms(samples: bytes | memoryview) -> float:
    pcm = array.array("h")
    pcm.frombytes(bytes(samples))
    if not pcm:
        return 0.0
    return math.sqrt(sum(s * s for s in pcm) / len(pcm))


@dataclass
class SpeechMeter:
    """Accumulates voiced audio from the agent track; speech once SPEECH_MIN_S is voiced."""

    voiced_s: float = 0.0
    first_voiced_at: float | None = None

    def add(self, rms: float, duration_s: float, now: float) -> bool:
        if rms >= SPEECH_RMS:
            if self.first_voiced_at is None:
                self.first_voiced_at = now
            self.voiced_s += duration_s
        return self.spoke

    @property
    def spoke(self) -> bool:
        return self.voiced_s >= SPEECH_MIN_S


@dataclass
class Observation:
    room: str
    started_at: float
    answered: bool = False
    agent_identity: str = ""
    worker_host: str = ""
    meter: SpeechMeter = field(default_factory=SpeechMeter)
    agent_text: list[str] = field(default_factory=list)
    error: str = ""

    def verdict(self) -> dict:
        spoke = self.meter.spoke
        first = self.meter.first_voiced_at
        return {
            "result": "pass" if spoke else "fail",
            "room": self.room,
            "answered": self.answered,
            "agent_identity": self.agent_identity or None,
            "worker_host": self.worker_host or None,
            "agent_spoke": spoke,
            "voiced_s": round(self.meter.voiced_s, 2),
            "first_speech_after_s": round(first - self.started_at, 2) if first else None,
            "agent_text": " ".join(self.agent_text)[:300] or None,
            "error": self.error or None,
        }


async def run(own_number: str, timeout_s: float) -> dict:
    from google.protobuf.duration_pb2 import Duration
    from livekit import api, rtc

    url = os.environ["LIVEKIT_URL"]
    room_name = f"{ROOM_PREFIX}{int(time.time())}"
    obs = Observation(room=room_name, started_at=time.monotonic())
    lkapi = api.LiveKitAPI(url, os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"])
    room = rtc.Room()
    spoke = asyncio.Event()
    tasks: set[asyncio.Task] = set()

    def note_agent(participant: rtc.RemoteParticipant) -> None:
        if participant.identity.startswith("agent-"):
            obs.agent_identity = participant.identity
            obs.worker_host = participant.attributes.get(WORKER_HOST_ATTRIBUTE, obs.worker_host)

    def note_guest(participant: rtc.RemoteParticipant) -> None:
        if participant.identity == "guest" and participant.attributes.get("sip.callStatus") == "active":
            obs.answered = True

    async def listen(track: rtc.RemoteAudioTrack) -> None:
        stream = rtc.AudioStream(track, sample_rate=16000, num_channels=1)
        async for event in stream:
            frame = event.frame
            duration = frame.samples_per_channel / frame.sample_rate
            if obs.meter.add(frame_rms(frame.data), duration, time.monotonic()):
                spoke.set()

    async def read_text(reader: rtc.TextStreamReader, identity: str) -> None:
        text = await reader.read_all()
        if identity.startswith("agent-") and text.strip():
            obs.agent_text.append(text.strip())

    @room.on("participant_connected")
    def _connected(participant: rtc.RemoteParticipant) -> None:
        note_agent(participant)
        note_guest(participant)

    @room.on("participant_attributes_changed")
    def _attributes(changed: dict, participant: rtc.Participant) -> None:
        if isinstance(participant, rtc.RemoteParticipant):
            note_agent(participant)
            note_guest(participant)

    @room.on("track_subscribed")
    def _subscribed(track: rtc.Track, publication, participant: rtc.RemoteParticipant) -> None:
        if participant.identity.startswith("agent-") and track.kind == rtc.TrackKind.KIND_AUDIO:
            note_agent(participant)
            task = asyncio.ensure_future(listen(track))
            tasks.add(task)

    def _text(reader: rtc.TextStreamReader, identity: str) -> None:
        task = asyncio.ensure_future(read_text(reader, identity))
        tasks.add(task)

    room.register_text_stream_handler(TRANSCRIPTION_TOPIC, _text)

    try:
        req = build_request(own_number, room_name)
        await lkapi.sip.create_sip_participant(api.CreateSIPParticipantRequest(
            sip_trunk_id=req["sip_trunk_id"],
            sip_call_to=req["sip_call_to"],
            room_name=req["room_name"],
            participant_identity=req["participant_identity"],
            participant_name=req["participant_name"],
            participant_attributes=req["participant_attributes"],
            wait_until_answered=False,
            ringing_timeout=Duration(seconds=req["ringing_timeout_s"]),
            max_call_duration=Duration(seconds=req["max_call_duration_s"]),
        ))
        # Hidden: the agent waits for the first participant and must find the SIP leg, not us.
        token = (
            api.AccessToken(os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"])
            .with_identity(f"canary-listener-{int(time.time())}")
            .with_grants(api.VideoGrants(
                room_join=True, room=room_name, hidden=True,
                can_publish=False, can_publish_data=False, can_subscribe=True,
            ))
            .to_jwt()
        )
        await room.connect(url, token, rtc.RoomOptions(auto_subscribe=True))
        for participant in room.remote_participants.values():
            note_agent(participant)
            note_guest(participant)
        try:
            await asyncio.wait_for(spoke.wait(), timeout=timeout_s)
            await asyncio.sleep(1.0)  # let the transcription text catch up
        except asyncio.TimeoutError:
            obs.error = f"no agent speech within {timeout_s:.0f}s"
    except Exception as error:  # report, never crash without a verdict
        obs.error = f"{type(error).__name__}: {str(error)[:200]}"
    finally:
        for participant in room.remote_participants.values():
            note_agent(participant)
            note_guest(participant)
        for task in tasks:
            task.cancel()
        try:
            await lkapi.room.delete_room(api.DeleteRoomRequest(room=room_name))
        except Exception:
            pass
        try:
            await room.disconnect()
        except Exception:
            pass
        await lkapi.aclose()
    return obs.verdict()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--place-call", action="store_true",
                        help="actually dial our own number (without it, print the plan and exit)")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S,
                        help="seconds to wait for agent speech after dialling")
    args = parser.parse_args()

    missing = [name for name in ("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "TELNYX_PHONE_NUMBER")
               if not os.environ.get(name, "").strip()]
    if missing:
        print(json.dumps({"result": "error", "error": f"missing env: {', '.join(missing)}"}))
        return 2
    own_number = os.environ["TELNYX_PHONE_NUMBER"].strip()
    try:
        build_request(own_number, ROOM_PREFIX + "plan")
    except ValueError as error:
        print(json.dumps({"result": "error", "error": str(error)}))
        return 2
    if not args.place_call:
        print("plan: dial our own line as a guest call into a "
              f"{ROOM_PREFIX}<ts> room, listen hidden for up to {args.timeout:.0f}s, "
              "then delete the room. Add --place-call to run it.")
        return 2

    verdict = asyncio.run(run(own_number, args.timeout))
    print(json.dumps(verdict))
    return 0 if verdict["result"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
