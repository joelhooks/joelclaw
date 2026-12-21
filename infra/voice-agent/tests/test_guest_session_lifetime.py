import asyncio
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit.agents import llm

import main as m


@pytest.mark.parametrize("during_goodbye", [False, True], ids=["after-opener", "during-goodbye"])
@pytest.mark.parametrize("facetime", [False, True], ids=["sip-inbound", "facetime"])
def test_guest_entrypoint_returns_when_session_closes(monkeypatch, during_goodbye, facetime):
    async def run():
        handlers = {}
        replies = []
        ready = asyncio.Event()
        reply_count = 2 if during_goodbye else 1

        def on(event):
            def register(handler):
                handlers.setdefault(event, []).append(handler)
                return handler
            return register

        def generate_reply(*, user_input, allow_interruptions=True):
            assert allow_interruptions is (not facetime or bool(replies))
            replies.append(user_input)
            if len(replies) == reply_count:
                ready.set()

        session = SimpleNamespace(on=on, start=AsyncMock(), generate_reply=generate_reply)
        room_name = "facetime-lifetime-test" if facetime else "call-inbound-lifetime-test"
        ctx = SimpleNamespace(room=SimpleNamespace(name=room_name), shutdown=Mock())
        greeting = m._FaceTimeGreeting({}) if facetime else None
        caller = m.FACETIME_GUEST_CALLER if facetime else "unknown"
        save_transcript = Mock()
        monkeypatch.setattr(m, "AgentSession", Mock(return_value=session))
        for name in ("build_tts", "build_llm", "_vad_for", "_turn_handling_options", "call_tracker"):
            monkeypatch.setattr(m, name, Mock())
        monkeypatch.setattr(m.deepgram, "STT", Mock())
        monkeypatch.setattr(m, "_save_guest_transcript", save_transcript)
        monkeypatch.setattr(m, "GUEST_MAX_SECONDS", 0 if during_goodbye else 600)

        async with (greeting.timeout if greeting else nullcontext()):
            if greeting:
                greeting.use_bridge_speech()
            call = asyncio.create_task(m._run_guest_session(
                ctx, {}, caller, greeting=greeting, bridge_identity="test-bridge" if facetime else "",
            ))
            try:
                await asyncio.wait_for(ready.wait(), 1)
                assert not call.done()
                for callback in handlers["close"]:
                    callback(None)
                await asyncio.wait_for(call, 0.5)
            finally:
                if not call.done():
                    call.cancel()
                    await asyncio.gather(call, return_exceptions=True)
        assert len(replies) == reply_count
        save_transcript.assert_called_once_with(session, ctx.room.name, caller, job_id="-")
        ctx.shutdown.assert_not_called()

    asyncio.run(run())


@pytest.mark.parametrize("phase", ["amd", "playout", "first-turn", "voicemail-tail", "call-cap", "goodbye"])
@pytest.mark.parametrize("end_signal", ["room", "session"])
def test_sip_outbound_guest_returns_as_soon_as_the_call_ends(monkeypatch, tmp_path, caplog, phase, end_signal):
    async def run():
        session_events = {}
        room_events = {}
        waiting = asyncio.Event()
        with_real_turn = phase == "call-cap" and end_signal == "room"
        history = llm.ChatContext()
        if with_real_turn:
            history.add_message(role="assistant", content="Hello, who's calling?")
        save_transcript = Mock(wraps=m._save_guest_transcript) if with_real_turn else Mock()
        play_wait_cancelled = asyncio.Event()

        class Handle:
            def __await__(self):
                async def playout():
                    waiting.set()
                    if phase == "playout":
                        try:
                            await asyncio.Future()
                        finally:
                            play_wait_cancelled.set()
                return playout().__await__()

        def say(*_args, **_kwargs):
            if phase == "call-cap":
                waiting.set()
            return Handle()

        def register_session_event(event):
            def register(handler):
                session_events[event] = handler
                return handler
            return register

        room = SimpleNamespace(
            name="call-outbound-guest-canary-lifetime-test",
            on=lambda event, handler: room_events.update({event: handler}),
            off=Mock(side_effect=lambda event, _: room_events.pop(event)),
        )
        ctx = SimpleNamespace(room=room, job=SimpleNamespace(id="AJ_test"), shutdown=Mock(), delete_room=AsyncMock())
        session = SimpleNamespace(
            on=register_session_event, start=AsyncMock(), say=Mock(side_effect=say), history=history,
            generate_reply=Mock(side_effect=lambda **_: waiting.set()),
        )
        spec = {"name": "Test", "topic": "canary", "brief": "test", "opener": "Hello.", "voicemail": "Test."}

        async def execute():
            if phase == "amd":
                waiting.set()
                await asyncio.Future()
            category = m.AMDCategory({
                "playout": "uncertain", "first-turn": "uncertain", "voicemail-tail": "machine-vm",
            }.get(phase, "human"))
            return SimpleNamespace(category=category, reason="test", delay=0.1, speech_duration=0.1)

        detector = SimpleNamespace(execute=execute)
        amd = AsyncMock()
        amd.__aenter__.return_value = detector
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setattr(m, "AMD", Mock(return_value=amd))
        monkeypatch.setattr(m, "AgentSession", Mock(return_value=session))
        for name in ("build_tts", "build_llm", "_vad_for", "_turn_handling_options", "call_tracker"):
            monkeypatch.setattr(m, name, Mock())
        monkeypatch.setattr(m.deepgram, "STT", Mock())
        monkeypatch.setattr(m, "_save_guest_transcript", save_transcript)
        monkeypatch.setattr(m, "GUEST_MAX_SECONDS", 0 if phase == "goodbye" else 600)

        call = asyncio.create_task(m._run_guest_outbound_session(ctx, {}, spec))
        try:
            await asyncio.wait_for(waiting.wait(), 1)
            assert not call.done()
            if end_signal == "room":
                # Room deletion can start SDK shutdown before it runs session close.
                if handler := room_events.get("disconnected"):
                    handler(m.rtc.DisconnectReason.ROOM_DELETED)
                save_transcript.assert_not_called()
            else:
                session_events["close"](None)
            await asyncio.wait_for(call, 0.5)
        finally:
            if not call.done():
                call.cancel()
                await asyncio.gather(call, return_exceptions=True)

        if end_signal == "room":
            save_transcript.assert_not_called()
            assert not list(tmp_path.rglob("*.md"))
            if with_real_turn:
                # As in SDK teardown, history can be finalized between room deletion and close.
                history.add_message(role="user", content="This is a real caller turn.")
            session_events["close"](None)
        save_transcript.assert_called_once()
        if with_real_turn:
            (transcript,) = tmp_path.rglob("*.md")
            text = transcript.read_text()
            assert f"room: {room.name}" in text
            assert "**Caller**: This is a real caller turn." in text
            assert [r.getMessage() for r in caplog.records if "Guest transcript outcome" in r.getMessage()] == [
                f"Guest transcript outcome room={room.name} job=AJ_test outcome=saved caller_turns=1 agent_turns=1 error_type=-",
            ]
            assert "This is a real caller turn." not in caplog.text
        assert room_events == {}
        ctx.shutdown.assert_not_called()
        ctx.delete_room.assert_not_awaited()
        if phase == "playout":
            assert play_wait_cancelled.is_set()
        amd.__aexit__.assert_awaited_once()

    asyncio.run(run())


@pytest.mark.parametrize("cannot_write", [False, True], ids=["short-history", "write-error"])
def test_guest_transcript_non_save_outcomes_are_counted_without_text(monkeypatch, tmp_path, caplog, cannot_write):
    monkeypatch.setenv("HOME", str(tmp_path))
    history = llm.ChatContext()
    history.add_message(role="assistant", content="This content must not go into logs.")
    if cannot_write:
        (tmp_path / ".joelclaw").touch()  # Block creation of the transcript directory.
        history.add_message(role="user", content="Neither should this real caller turn.")

    m._save_guest_transcript(SimpleNamespace(history=history), "call-outbound-guest-test", "Test", job_id="AJ_test")

    (outcome,) = [r for r in caplog.records if r.getMessage().startswith("Guest transcript ")]
    assert outcome.levelname == ("ERROR" if cannot_write else "INFO")
    if cannot_write:
        assert outcome.getMessage() == (
            "Guest transcript outcome room=call-outbound-guest-test job=AJ_test outcome=error "
            "caller_turns=1 agent_turns=1 error_type=NotADirectoryError"
        )
    else:
        assert outcome.getMessage() == (
            "Guest transcript outcome room=call-outbound-guest-test job=AJ_test outcome=skipped_short_history "
            "caller_turns=0 agent_turns=1 error_type=-"
        )
    assert "This content" not in caplog.text and "real caller turn" not in caplog.text
    assert not list(tmp_path.rglob("*.md"))
