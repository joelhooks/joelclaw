import array
import asyncio
import math
import re
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit import api, rtc
from livekit.agents import llm

import canary_guest_call as canary
import main


def _tone(amplitude: int, samples: int = 160) -> bytes:
    return array.array("h", [int(amplitude * math.sin(i / 3)) for i in range(samples)]).tobytes()


def test_request_only_dials_our_own_number_into_a_guest_room() -> None:
    req = canary.build_request("+13605550100", canary.ROOM_PREFIX + "1")
    assert req["sip_call_to"] == "+13605550100"
    assert req["sip_trunk_id"] == main.OUTBOUND_TRUNK_ID
    assert req["room_name"].startswith(main.GUEST_OUTBOUND_ROOM_PREFIX)
    assert req["max_call_duration_s"] <= 120
    with pytest.raises(ValueError):
        canary.build_request("13605550100", canary.ROOM_PREFIX + "1")
    with pytest.raises(ValueError):
        canary.build_request("+13605550100", "call-outbound-joel-1")


def test_canary_attributes_pass_the_agents_guest_checks() -> None:
    spec = main.guest_call_spec(canary.CANARY_SPEC)
    assert spec is not None, "guest-topics/canary.md must exist and the attributes must validate"
    # Person or recording, the agent has approved words to say, so a healthy agent always speaks.
    for category in ("human", "uncertain", "machine-vm"):
        action, text = main.guest_greeting_plan(category, spec)
        assert action in ("opener", "voicemail") and text


def test_silence_is_not_speech_and_sustained_voice_is() -> None:
    meter = canary.SpeechMeter()
    now = time.monotonic()
    for _ in range(100):
        assert not meter.add(canary.frame_rms(_tone(0)), 0.01, now)
    for _ in range(100):
        meter.add(canary.frame_rms(_tone(40)), 0.01, now)  # line noise
    assert not meter.spoke
    for _ in range(29):
        meter.add(canary.frame_rms(_tone(4000)), 0.01, now)
    assert not meter.spoke
    meter.add(canary.frame_rms(_tone(4000)), 0.02, now)
    assert meter.spoke and meter.first_voiced_at == now


def test_verdict_fails_closed_when_nothing_was_heard() -> None:
    obs = canary.Observation(room="r", started_at=time.monotonic())
    verdict = obs.verdict()
    assert verdict["result"] == "fail" and verdict["agent_spoke"] is False


def test_worker_host_is_a_short_name() -> None:
    assert main.worker_host() and "." not in main.worker_host()


@pytest.mark.parametrize("route", ["own-number", "other-allowlisted", "other-unlisted"])
def test_fixed_canary_answer_is_only_on_exact_opener_one_time_on_own_sip_leg(monkeypatch, route):
    async def run():
        own, allowlisted, unlisted = "+15555550111", "+15555550112", "+15555550113"
        number = {"own-number": own, "other-allowlisted": allowlisted, "other-unlisted": unlisted}[route]
        monkeypatch.setenv("TELNYX_PHONE_NUMBER", own)
        participant = SimpleNamespace(identity="sip-caller", kind=rtc.ParticipantKind.PARTICIPANT_KIND_SIP,
                                      attributes={"sip.phoneNumber": number})
        ctx = SimpleNamespace(room=SimpleNamespace(name="voice-canary-answer-test"),
                              wait_for_participant=AsyncMock(return_value=participant))
        session = SimpleNamespace(start=AsyncMock(), say=Mock(), generate_reply=Mock())
        session_factory = Mock(return_value=session)
        monkeypatch.setattr(main, "AgentSession", session_factory)
        detector = Mock()
        monkeypatch.setattr(main, "EnglishModel", lambda: detector)
        for name in ("_vad_for", "build_tts", "build_llm", "call_tracker"):
            monkeypatch.setattr(main, name, Mock())
        monkeypatch.setattr(main.deepgram, "STT", Mock())
        opener = canary.CANARY_SPEC["guest_opener"]
        phrase = "I can hear you clearly, thanks for checking the line."

        class NormalSipPath(Exception):
            pass

        caller_allowed = main._caller_allowed

        def stop_at_normal_sip(caller, allowed):
            assert caller_allowed(caller, allowed)[0] is (route == "other-allowlisted")
            raise NormalSipPath

        monkeypatch.setattr(main, "_caller_allowed", stop_at_normal_sip)
        run_call = main._run_connected_call(ctx, {}, main._normalized_allowlist({"security": {"allowed_callers": [allowlisted]}}),
                                            False, None, None)
        if route != "own-number":
            with pytest.raises(NormalSipPath):
                await run_call
            session.start.assert_not_awaited()
            session.say.assert_not_called()
            return

        # Do not wait out the synthetic branch's teardown grace in this unit test.
        monkeypatch.setattr(main.asyncio, "sleep", AsyncMock())
        await run_call
        assert session_factory.call_args.kwargs["turn_handling"]["turn_detection"] is detector
        start_options = session.start.await_args.kwargs["room_options"]
        assert start_options.text_input is False and start_options.participant_identity == participant.identity
        agent = session.start.await_args.kwargs["agent"]
        monkeypatch.setattr(type(agent), "session", property(lambda _: session))
        recognized = opener.replace("ShitRat's", "Shit Rat’s").replace(",", "").upper()
        async def finish_turn(heard):
            message = llm.ChatMessage(role="user", content=[heard])
            with pytest.raises(main.StopResponse):
                await agent.on_user_turn_completed(None, message)

        front, tail = recognized.split(" RAT’S", 1)
        tail = "RAT’S" + tail
        for heard in ("This is not the guest canary.", f"{opener} And something extra.", front):
            await finish_turn(heard)
            session.say.assert_not_called()
        await finish_turn(tail)
        session.say.assert_called_once_with(phrase)
        await finish_turn(opener)
        session.say.assert_called_once_with(phrase)

    asyncio.run(run())


@pytest.mark.parametrize("identity, kind, track_id, final, expected", [
    ("guest", rtc.ParticipantKind.PARTICIPANT_KIND_SIP, "TR_sip", "true", True),
    ("guest", rtc.ParticipantKind.PARTICIPANT_KIND_SIP, "TR_agent", "true", False),
    ("guest", rtc.ParticipantKind.PARTICIPANT_KIND_SIP, "TR_sip", "false", False),
    ("guest", rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD, "TR_sip", "true", False),
    ("agent-test", rtc.ParticipantKind.PARTICIPANT_KIND_SIP, "TR_sip", "true", False),
])
def test_caller_final_requires_the_sip_audio_track(identity, kind, track_id, final, expected):
    publication = SimpleNamespace(kind=rtc.TrackKind.KIND_AUDIO)
    participant = SimpleNamespace(identity=identity, kind=kind, track_publications={"TR_sip": publication})
    attributes = {"lk.transcribed_track_id": track_id, "lk.transcription_final": final}
    assert canary.is_caller_final(participant, attributes) is expected


@pytest.mark.parametrize("caller_turn", [False, True])
def test_first_audio_pass_does_not_hide_caller_turn_timeout(monkeypatch, caller_turn):
    async def run():
        obs = canary.Observation(room="r", started_at=time.monotonic())
        obs.meter.add(4000, 0.31, time.monotonic())
        heard_audio, heard_caller_turn = asyncio.Event(), asyncio.Event()
        heard_audio.set()
        monkeypatch.setattr(canary, "CALLER_TURN_TIMEOUT_S", 0.02)
        monkeypatch.setattr(canary, "CALLER_TURN_COMMIT_GRACE_S", 0)
        if caller_turn:
            obs.caller_turn_heard = True
            heard_caller_turn.set()
        await canary.wait_for_call_proof(obs, heard_audio, heard_caller_turn, 1)
        verdict = obs.verdict()
        assert verdict["first_audio_result"] == "pass"
        assert verdict["caller_turn_heard"] is caller_turn
        assert verdict["result"] == ("pass" if caller_turn else "fail")
        assert (verdict["error"] is None) is caller_turn
        if not caller_turn:
            hint = verdict["outbound_action_log_regex"]
            for action in ("voicemail", "hangup", "opener"):
                assert re.search(hint, f"Guest outbound action={action} room=r")
                assert not re.search(hint, f"Guest outbound action={action} room=r-other")

    asyncio.run(run())


@pytest.mark.parametrize("final_kind", ["matching", "split", "extra-word", "missing-middle", "wrong-text", "other-track"])
def test_canary_listens_for_matching_caller_final_before_deleting_room(monkeypatch, final_kind):
    async def run():
        events = {}
        caller = SimpleNamespace(
            identity="guest", kind=rtc.ParticipantKind.PARTICIPANT_KIND_SIP,
            attributes={"sip.callStatus": "active"},
            track_publications={"TR_sip": SimpleNamespace(kind=rtc.TrackKind.KIND_AUDIO)},
        )
        agent = SimpleNamespace(identity="agent-test", attributes={})
        room = SimpleNamespace(
            remote_participants={caller.identity: caller, agent.identity: agent},
            on=lambda event: lambda handler: events.setdefault(event, handler),
            register_text_stream_handler=lambda topic, handler: events.setdefault(topic, handler),
            disconnect=AsyncMock(),
        )
        track = SimpleNamespace(kind=rtc.TrackKind.KIND_AUDIO)
        finals = {
            "split": ["I can hear you clearly.", "Thanks for checking the line."],
            "extra-word": ["I can hear you very clearly.", "Thanks for checking the line."],
            "missing-middle": ["I can hear you clearly.", "Something else.", "Thanks for checking the line."],
            "wrong-text": ["This is not the synthetic reply."],
        }.get(final_kind, ["I can hear you clearly. Thanks for checking the line."])
        read_finals = []

        def reader_for(index, text):
            async def final_text():
                if index == 0:
                    await asyncio.sleep(0)  # The first reader can finish after the next arrives.
                read_finals.append(text)
                return text

            return SimpleNamespace(info=SimpleNamespace(attributes={
                "lk.transcribed_track_id": "TR_other" if final_kind == "other-track" else "TR_sip",
                "lk.transcription_final": "true",
            }), read_all=final_text)

        async def connect(*_, **__):
            events["track_subscribed"](track, None, agent)
            for index, text in enumerate(finals):
                events[canary.TRANSCRIPTION_TOPIC](reader_for(index, text), caller.identity)

        async def audio_events(*_, **__):
            for _ in range(16):
                yield SimpleNamespace(frame=SimpleNamespace(data=_tone(4000, 320), sample_rate=16000,
                                                            samples_per_channel=320))

        deleted_after_reading = []

        async def delete_room(request):
            assert request.room.startswith(canary.ROOM_PREFIX)
            deleted_after_reading.extend(read_finals)

        room.connect = connect
        client = SimpleNamespace(
            sip=SimpleNamespace(create_sip_participant=AsyncMock()),
            room=SimpleNamespace(delete_room=AsyncMock(side_effect=delete_room)), aclose=AsyncMock(),
        )
        monkeypatch.setattr(api, "LiveKitAPI", lambda *_: client)
        monkeypatch.setattr(rtc, "Room", lambda: room)
        monkeypatch.setattr(rtc, "AudioStream", audio_events)
        monkeypatch.setattr(canary, "CALLER_TURN_TIMEOUT_S", 0.02)
        monkeypatch.setattr(canary, "CALLER_TURN_COMMIT_GRACE_S", 0)
        for var in ("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"):
            monkeypatch.setenv(var, "unit-test-placeholder" * 2)
        verdict = await canary.run("+15555550111", 1)
        client.room.delete_room.assert_awaited_once()
        assert verdict["first_audio_result"] == "pass"
        matched = final_kind in {"matching", "split"}
        assert verdict["caller_turn_heard"] is matched
        assert verdict["result"] == ("pass" if matched else "fail")
        assert verdict["agent_text"] is None
        assert deleted_after_reading == ([] if final_kind == "other-track" else finals)

    asyncio.run(run())
