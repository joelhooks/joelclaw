import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

import main as m


@pytest.mark.parametrize("during_goodbye", [False, True], ids=["after-opener", "during-goodbye"])
def test_guest_entrypoint_returns_when_session_closes(monkeypatch, during_goodbye):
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

        def generate_reply(*, user_input):
            replies.append(user_input)
            if len(replies) == reply_count:
                ready.set()

        session = SimpleNamespace(on=on, start=AsyncMock(), generate_reply=generate_reply)
        ctx = SimpleNamespace(room=SimpleNamespace(name="facetime-lifetime-test"), shutdown=Mock())
        greeting = m._FaceTimeGreeting({})
        save_transcript = Mock()
        monkeypatch.setattr(m, "AgentSession", Mock(return_value=session))
        for name in ("build_tts", "build_llm", "_vad_for", "_turn_handling_options", "call_tracker"):
            monkeypatch.setattr(m, name, Mock())
        monkeypatch.setattr(m.deepgram, "STT", Mock())
        monkeypatch.setattr(m, "_save_guest_transcript", save_transcript)
        monkeypatch.setattr(m, "GUEST_MAX_SECONDS", 0 if during_goodbye else 600)

        async with greeting.timeout:
            greeting.use_bridge_speech()
            call = asyncio.create_task(m._run_guest_session(
                ctx, {}, m.FACETIME_GUEST_CALLER, greeting=greeting, bridge_identity="test-bridge",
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
        save_transcript.assert_called_once_with(session, ctx.room.name, m.FACETIME_GUEST_CALLER)
        ctx.shutdown.assert_not_called()

    asyncio.run(run())
