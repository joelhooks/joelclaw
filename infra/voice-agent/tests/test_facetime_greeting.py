"""Drive the call entrypoint with Deepgram events and an inert RoomIO boundary."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit.agents import stt

import main as m
from test_facetime_trust import IDENT, JOEL_EMAIL, JOEL_NUMBER, NOW, ROOM, SECRET, attrs


@pytest.mark.parametrize(
    ("path", "heard", "opens", "opener", "ending"),
    [
        ("trusted", None, True, "exactly two beats", "endpoint"),
        ("trusted", None, True, "exactly two beats", "late-final"),
        ("trusted", None, True, "exactly two beats", "usage-after-final"),
        ("trusted", None, True, "exactly two beats", "usage-hard-cap"),
        ("guest", "chime", True, "Ask who's calling", "endpoint"),
        ("locked", "Speech", True, m.LOCKED_OPENER, "endpoint"),
        ("locked-refused", "speech ", True, m.LOCKED_REFUSED, "endpoint"),
        ("trusted", "speech", True, "exactly two beats", "endpoint"),
        ("guest", "speech", True, "Ask who's calling", "late-final"),
        ("locked", "speech", True, m.LOCKED_OPENER, "endpoint"),
        ("trusted", None, False, None, None),
        ("guest", "chime", False, None, None),
        ("locked", "unknown", False, None, None),
        ("startup-timeout", None, False, None, None),
        ("sip", "speech", True, m.LOCKED_OPENER, None),
        ("sip-guest", None, True, "Ask who's calling", None),
        ("sip-outbound", None, True, "lead with the reason", None),
    ],
)
def test_greeting(monkeypatch, caplog, tmp_path, path, heard, opens, opener, ending):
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
        chime = face and heard == "chime"
        chime_audio = asyncio.Queue()

        class BridgeAudio:
            async def __aiter__(self):
                while True:
                    yield m.rtc.AudioFrameEvent(await chime_audio.get())

            async def aclose(self):
                pass

        raw_audio = Mock(return_value=BridgeAudio())
        monkeypatch.setattr(m.rtc.AudioStream, "from_participant", raw_audio)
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
        soft_cap_s, hard_cap_s = 0.10, 0.45
        monkeypatch.setattr(m, "_FACETIME_OPENING_SOFT_CAP_S", soft_cap_s)
        monkeypatch.setattr(m, "_FACETIME_OPENING_HARD_CAP_S", hard_cap_s)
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
        slow_probe = Mock(return_value="")
        monkeypatch.setattr(m, "_gather_context_slow", slow_probe)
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
            usage = stt.RecognitionUsage(audio_duration=1.0) if event_kind == kind.RECOGNITION_USAGE else None
            consumed = asyncio.Event()
            incoming.put_nowait((stt.SpeechEvent(type=event_kind, alternatives=alternatives, recognition_usage=usage), consumed))
            await asyncio.wait_for(consumed.wait(), 0.5)

        class FakeSession:
            def __init__(self, *, turn_handling, **_):
                session_options.update(turn_handling)

            def on(self, _):
                return lambda handler: handler

            async def start(self, *, agent, room, room_options):
                nonlocal audio_task, gate
                if face:
                    gate = agent.greeting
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

            def generate_reply(self, *, user_input, allow_interruptions=True):
                assert allow_interruptions is not face
                spoken.append(("generate", user_input))
                greeting.set()

        monkeypatch.setattr(m, "AgentSession", FakeSession)
        audio_task = None
        gate = None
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
                    (kind.RECOGNITION_USAGE, None), (kind.START_OF_SPEECH, None), (kind.INTERIM_TRANSCRIPT, ""),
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
                    if chime:
                        assert not spoken  # A chime join waits for quiet, even with a word.
                        frame = m.rtc.AudioFrame(
                            data=bytes(640), sample_rate=16_000, num_channels=1, samples_per_channel=320,
                        )
                        for _ in range(150):
                            chime_audio.put_nowait(frame)
                    # Greeting doesn't also wait for the STT endpoint.
                    await asyncio.wait_for(greeting.wait(), 0.5)
                held = "FaceTime greeting held for quiet after chime" if chime else "FaceTime greeting held until caller speech"
                assert caplog.text.count(held) == 1
                assert "test phrase" not in caplog.text
            if face:
                if ending == "late-final":
                    await asyncio.sleep(soft_cap_s)
                    await input_event(kind.INTERIM_TRANSCRIPT, "Still the opening utterance")
                    await input_event(kind.FINAL_TRANSCRIPT, "Still the opening utterance")
                elif ending == "usage-after-final":
                    # No endpoint; a usage tick opens the gate in silence after the soft cap.
                    await input_event(kind.FINAL_TRANSCRIPT, "Hello, test phrase?")
                    assert not gate._first_utterance_ended
                    await asyncio.sleep(soft_cap_s)
                    await input_event(kind.RECOGNITION_USAGE)
                    assert gate._first_utterance_ended
                elif ending == "usage-hard-cap":
                    # No final or endpoint; a usage tick advances the gate at the hard cap.
                    await asyncio.sleep(soft_cap_s)
                    await input_event(kind.RECOGNITION_USAGE)
                    assert not gate._first_utterance_ended
                    await asyncio.sleep(hard_cap_s - soft_cap_s)
                    await input_event(kind.RECOGNITION_USAGE)
                    assert gate._first_utterance_ended
                elif ending == "endpoint" and not heard_on_bridge:
                    await input_event(kind.FINAL_TRANSCRIPT, "Hello, test phrase?")
                    await input_event(kind.FINAL_TRANSCRIPT, "Another chunk of the opener")
                    await input_event(kind.END_OF_SPEECH)
                # The opener never becomes an automatic reply; only non-speech usage gets through.
                assert all(e.type == kind.RECOGNITION_USAGE for e in automatic_stt)
                assert len(automatic_stt) == {
                    "usage-after-final": 2, "usage-hard-cap": 3,
                }.get(ending, int(not heard_on_bridge))
                if opens and path in ("guest", "trusted"):
                    await input_event(kind.INTERIM_TRANSCRIPT, "A second")
                    await input_event(kind.FINAL_TRANSCRIPT, "A second turn")
                    assert [e.alternatives[0].text for e in automatic_stt if e.alternatives] == [
                        "A second", "A second turn",
                    ]
            assert session_options["preemptive_generation"]["enabled"] is True
            if not opens:
                await asyncio.wait_for(call, 0.5)
                assert len(shutdowns) == 1
                missing = "quiet or caller speech after chime" if chime else "caller speech"
                assert caplog.text.count(f"FaceTime no {missing} in 0.15 s, leaving") == 1
                assert "FaceTime caller spoke" not in caplog.text
                assert not spoken and not hangups and not spawn.called
                assert raw_audio.called is chime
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
            elif chime:
                assert caplog.text.count("FaceTime chime followed by 3 s of quiet; greeting") == 1
                assert raw_audio.call_args.kwargs["participant"] is participant
            elif face:
                assert caplog.text.count("FaceTime caller spoke after") == 1
                raw_audio.assert_not_called()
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
            if face and (not opens or path != "trusted"):
                slow_probe.assert_not_called()

    asyncio.run(run())


@pytest.mark.parametrize("bridge_joins", [False, True])
def test_listen_timeout_scope(monkeypatch, caplog, bridge_joins):
    async def run():
        monkeypatch.setattr(m, "load_config", lambda: {"facetime": {"listen_timeout_s": 0.05}})
        monkeypatch.setattr(m, "_facetime_claim_secret", lambda: SECRET)
        monkeypatch.setattr(m.time, "time", lambda: NOW)
        monkeypatch.setattr(m, "_facetime_scrub_env", Mock())
        monkeypatch.setattr(m, "_announce_worker", Mock())
        probe = Mock()
        monkeypatch.setattr(m, "_gather_context_slow", probe)
        guest = AsyncMock(side_effect=TimeoutError("unrelated guest timeout"))
        monkeypatch.setattr(m, "_run_guest_session", guest)

        async def wait_for_participant():
            if bridge_joins:
                return SimpleNamespace(identity=IDENT, kind=m.rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD,
                                       attributes={**attrs(caller=m.FACETIME_GUEST_CALLER), "facetime.heard": "speech"})
            await asyncio.Future()

        ctx = SimpleNamespace(connect=AsyncMock(), room=SimpleNamespace(name=ROOM), shutdown=Mock(),
                              wait_for_participant=AsyncMock(side_effect=wait_for_participant))
        if bridge_joins:
            with pytest.raises(TimeoutError, match="unrelated guest timeout"):
                await m.entrypoint(ctx)
            guest.assert_awaited_once()
            ctx.shutdown.assert_not_called()
            assert "FaceTime no caller speech" not in caplog.text
        else:
            await asyncio.wait_for(m.entrypoint(ctx), 1)
            ctx.wait_for_participant.assert_awaited_once()
            guest.assert_not_awaited()
            ctx.shutdown.assert_called_once_with(reason="no caller speech in FaceTime room")
            assert caplog.text.count("FaceTime no caller speech in 0.05 s, leaving") == 1
        probe.assert_not_called()

    asyncio.run(run())
