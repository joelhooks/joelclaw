"""Drive the call entrypoint with Deepgram events and an inert RoomIO boundary."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit.agents import stt

import main as m
from test_facetime_trust import IDENT, JOEL_EMAIL, JOEL_NUMBER, NOW, ROOM, SECRET, attrs


@pytest.mark.parametrize(
    ("path", "heard", "opens", "opener", "has_endpoint"),
    [
        ("trusted", None, True, "exactly two beats", True),
        ("trusted", None, True, "exactly two beats", False),
        ("guest", "chime", True, "Ask who's calling", True),
        ("locked", "Speech", True, m.LOCKED_OPENER, True),
        ("locked-refused", "speech ", True, m.LOCKED_REFUSED, True),
        ("trusted", "speech", True, "exactly two beats", True),
        ("guest", "speech", True, "Ask who's calling", True),
        ("locked", "speech", True, m.LOCKED_OPENER, True),
        ("trusted", None, False, None, True),
        ("guest", "chime", False, None, True),
        ("locked", "unknown", False, None, True),
        ("startup-timeout", None, False, None, True),
        ("sip", "speech", True, m.LOCKED_OPENER, True),
        ("sip-guest", None, True, "Ask who's calling", True),
        ("sip-outbound", None, True, "lead with the reason", True),
    ],
)
def test_greeting(monkeypatch, caplog, tmp_path, path, heard, opens, opener, has_endpoint):
    async def run():
        spoken = []
        automatic_stt = []
        greeting = asyncio.Event()
        started = asyncio.Event()
        incoming = asyncio.Queue()
        kind = stt.SpeechEventType
        hangups = []
        shutdowns = []
        session_options = {}
        face = not path.startswith("sip")
        heard_on_bridge = face and heard == "speech"
        caller = m.FACETIME_GUEST_CALLER if path == "guest" else JOEL_EMAIL
        participant = SimpleNamespace(
            sid="bridge-sid", identity=IDENT, kind=m.rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD,
            attributes=attrs(caller=caller),
        )
        room_name = ROOM if face else "call-inbound-test"
        if not face:
            participant.kind = m.rtc.ParticipantKind.PARTICIPANT_KIND_SIP
            participant.attributes = {"sip.phoneNumber": JOEL_NUMBER if path != "sip-guest" else "+15555550115"}
            if path == "sip-outbound":
                room_name = m.OUTBOUND_ROOM_PREFIX + "test"
                participant.attributes.update({"sip.trunkID": m.OUTBOUND_TRUNK_ID, "call_reason": "SIP test reason"})
        elif path == "trusted":
            participant.attributes["call_reason"] = "Not the SIP outbound opener"
        if heard is not None:
            participant.attributes["facetime.heard"] = heard
        local = SimpleNamespace(sid="local-sid", set_track_subscription_permissions=Mock())
        roster = [local, participant]
        if path.startswith("locked"):
            roster.append(SimpleNamespace(sid="extra-sid", identity="extra"))
        room = SimpleNamespace(
            name=room_name, remote_participants={IDENT: participant},
            local_participant=local, on=Mock(),
        )
        ctx = SimpleNamespace(
            room=room, connect=AsyncMock(), wait_for_participant=AsyncMock(return_value=participant),
            api=SimpleNamespace(room=SimpleNamespace(
                list_participants=AsyncMock(return_value=SimpleNamespace(participants=roster)),
            )),
            shutdown=lambda *, reason: shutdowns.append(reason), add_shutdown_callback=Mock(),
            delete_room=AsyncMock(side_effect=lambda: hangups.append(True)),
        )
        cfg = {"facetime": {"joel_handles": [JOEL_EMAIL], "listen_timeout_s": 1 if opens else 0.15},
               "security": {"allowed_callers": [JOEL_NUMBER]}}
        monkeypatch.setattr(m, "load_config", lambda: cfg)
        opening_cap_s = 0.20
        monkeypatch.setattr(m, "_FACETIME_OPENING_UTTERANCE_MAX_S", opening_cap_s)
        monkeypatch.setenv("JOEL_PHONE_NUMBER", JOEL_NUMBER)
        monkeypatch.setattr(m, "_facetime_claim_secret", lambda: SECRET)
        monkeypatch.setattr(m.time, "time", lambda: NOW)
        monkeypatch.setattr(m, "FACETIME_TRUST_STATE", tmp_path / "trust.json")
        monkeypatch.setattr(m, "CALLBACK_LOG", tmp_path / "callback.log")
        monkeypatch.setattr(m, "callback_allowed", lambda: path != "locked-refused")
        spawn = Mock()
        monkeypatch.setattr(m.subprocess, "Popen", spawn)
        for name in ("_announce_worker", "_facetime_scrub_env", "_vad_for", "_arm_cover", "build_tts", "build_llm"):
            monkeypatch.setattr(m, name, Mock())
        monkeypatch.setattr(m.deepgram, "STT", Mock())
        monkeypatch.setattr(m, "EnglishModel", Mock())
        monkeypatch.setattr(m, "build_system_instructions", lambda: "")
        monkeypatch.setattr(m, "_gather_context_fast", lambda _: "test context")
        monkeypatch.setattr(m, "_gather_context_slow", lambda: "")
        monkeypatch.setattr(m.voice_snapshot, "read", lambda: SimpleNamespace())
        monkeypatch.setattr(m.voice_snapshot, "age_seconds", lambda _: 0)
        monkeypatch.setattr(m.ratking_cli, "peek", lambda *_: SimpleNamespace(ok=False))
        monkeypatch.setattr(m.voice_snapshot, "mail_offered_seq", lambda: 0)
        monkeypatch.setattr(m.call_tracker, "track_session_start", Mock())
        monkeypatch.setattr(m.call_tracker, "start_heartbeat", Mock())

        async def stt_source(*_):
            while True:
                event, consumed = await incoming.get()
                yield event
                consumed.set()

        monkeypatch.setattr(m.Agent.default, "stt_node", stt_source)

        async def input_event(event_kind, transcript=None):
            alternatives = [] if transcript is None else [stt.SpeechData(language="en", text=transcript)]
            consumed = asyncio.Event()
            incoming.put_nowait((stt.SpeechEvent(type=event_kind, alternatives=alternatives), consumed))
            await asyncio.wait_for(consumed.wait(), 0.5)

        class FakeSession:
            def __init__(self, *, turn_handling, **_):
                session_options.update(turn_handling)

            def on(self, _):
                return lambda handler: handler

            async def start(self, *, agent, room, room_options):
                nonlocal audio_task
                if face:
                    assert room_options.text_input is False
                    assert room_options.participant_identity == IDENT
                else:
                    assert room_options.get_text_input_options() is not None

                async def run_audio():
                    async for event in agent.stt_node(None, None):
                        automatic_stt.append(event)
                audio_task = asyncio.create_task(run_audio())
                if heard_on_bridge and path == "guest":
                    await input_event(kind.INTERIM_TRANSCRIPT, "Buffered before startup finished")
                started.set()
                if path == "startup-timeout":
                    await asyncio.Future()

            def say(self, text, *, allow_interruptions):
                assert allow_interruptions is False
                spoken.append(("say", text))
                greeting.set()
                return SimpleNamespace(wait_for_playout=AsyncMock())

            def generate_reply(self, *, user_input):
                spoken.append(("generate", user_input))
                greeting.set()

        monkeypatch.setattr(m, "AgentSession", FakeSession)
        audio_task = None
        call = asyncio.create_task(m.entrypoint(ctx))
        try:
            await asyncio.wait_for(started.wait(), 0.5)
            if heard_on_bridge:
                # The Mini heard the opener. No new transcript is needed after startup.
                await asyncio.wait_for(greeting.wait(), 0.5)
                assert "FaceTime greeting held until caller speech" not in caplog.text
            elif face:
                assert not spoken
                for event_kind, transcript in [
                    (kind.START_OF_SPEECH, None), (kind.INTERIM_TRANSCRIPT, ""),
                    (kind.FINAL_TRANSCRIPT, "?! 123"), (kind.FINAL_TRANSCRIPT, "[ringing]"),
                    (kind.END_OF_SPEECH, None),
                ]:
                    await input_event(event_kind, transcript)
                    assert not spoken
                    assert not spawn.called
                if opens:
                    await input_event(kind.START_OF_SPEECH)
                    first = kind.FINAL_TRANSCRIPT if path.startswith("locked") else kind.INTERIM_TRANSCRIPT
                    await input_event(first, "Hello, test phrase?")
                    # Greeting starts without waiting for the first utterance's endpoint.
                    await asyncio.wait_for(greeting.wait(), 0.5)
                    await input_event(kind.FINAL_TRANSCRIPT, "Hello, test phrase?")
                    await input_event(kind.FINAL_TRANSCRIPT, "Another chunk of the opener")
                    if has_endpoint:
                        await input_event(kind.END_OF_SPEECH)
                assert caplog.text.count("FaceTime greeting held until caller speech") == 1
                assert "test phrase" not in caplog.text
            if face:
                # No first-utterance transcript ever enters the SDK's automatic reply path.
                assert not automatic_stt
                if opens and path in ("guest", "trusted"):
                    if not has_endpoint:
                        # No endpoint at any time, not even before the next transcript.
                        await asyncio.sleep(opening_cap_s)
                    else:
                        await input_event(kind.START_OF_SPEECH)
                    await input_event(kind.INTERIM_TRANSCRIPT, "A second")
                    await input_event(kind.FINAL_TRANSCRIPT, "A second turn")
                    assert [e.alternatives[0].text for e in automatic_stt if e.alternatives] == [
                        "A second", "A second turn",
                    ]
            assert session_options["preemptive_generation"]["enabled"] is True
            if not opens:
                await asyncio.wait_for(call, 0.5)
                assert len(shutdowns) == 1
                assert caplog.text.count("FaceTime no caller speech in 0.15 s, leaving") == 1
                assert "FaceTime caller spoke" not in caplog.text
                assert not spoken and not hangups and not spawn.called
                return

            await asyncio.wait_for(greeting.wait(), 0.5)
            assert len(spoken) == 1
            mode, prompt = spoken[0]
            assert opener in prompt
            assert (mode == "say") is (path in {"sip", "locked", "locked-refused"})
            assert spawn.called is (path in {"sip", "locked"})
            if heard_on_bridge:
                assert caplog.text.count("FaceTime bridge heard caller speech; greeting at join") == 1
                assert "FaceTime caller spoke after" not in caplog.text
            elif face:
                assert caplog.text.count("FaceTime caller spoke after") == 1
            else:
                assert "FaceTime greeting" not in caplog.text
        finally:
            if call.done() and not call.cancelled():
                call.result()
            else:
                call.cancel()
                await asyncio.gather(call, return_exceptions=True)
            if audio_task is not None:
                audio_task.cancel()
                await asyncio.gather(audio_task, return_exceptions=True)

    asyncio.run(run())
