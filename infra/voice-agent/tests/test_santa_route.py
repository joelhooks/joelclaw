import asyncio
import json
import logging
import re
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit import rtc

import main as m

ROOM = "facetime-1900000000"


def receipts(capsys):
    captured = capsys.readouterr()
    assert not re.search(r"\d{7,}", captured.out + captured.err)
    records = [json.loads(line) for line in captured.out.splitlines()]
    assert all(set(record) == {"level", "message"} for record in records)
    return [record["message"] for record in records]


@pytest.fixture
def window(monkeypatch, tmp_path):
    window = m.santa_window.SantaWindow(tmp_path)
    window.directory.chmod(0o700)
    monkeypatch.setattr(m.santa_window, "SantaWindow", lambda: window)
    return window


@pytest.fixture(autouse=True)
def restore_test_process_logging(monkeypatch):
    previous = logging.root.manager.disable
    monkeypatch.setattr(m.multiprocessing, "parent_process", lambda: object())
    yield
    logging.disable(previous)


@pytest.mark.parametrize("name", [
    "facetime-smoke-signed-1234567890", "facetime-smoke-forged-1234567890", "facetime-smoke-chime-t1-1234567890",
    "facetime-canary-1234567890", "canary-worker-1234567890", "canary-verify-guest-1234567890", "canary-verify-1234567890",
    "canary-synthetic-1234567890", "call-outbound-guest-canary-1234567890", "call-_test_1234567890",
])
def test_smokes_canaries_and_non_bridge_names_never_use_santa(monkeypatch, window, name):
    window.arm()
    monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock())

    async def run():
        ctx = SimpleNamespace(room=SimpleNamespace(name=name), shutdown=Mock())
        caller = m.FACETIME_GUEST_CALLER if name.startswith("facetime-") else ""
        assert not await m._maybe_run_santa(ctx, {}, SimpleNamespace(), caller, m._FaceTimeGreeting({}), set())
        ctx.shutdown.assert_not_called()

    asyncio.run(run())
    run_santa.assert_not_awaited()


@pytest.mark.parametrize(("name", "caller", "reason"), [
    ("facetime-123456789", m.FACETIME_GUEST_CALLER, "invalid_room"),
    ("facetime-12345678901", m.FACETIME_GUEST_CALLER, "invalid_room"),
    ("facetime-1234567890-suffix", m.FACETIME_GUEST_CALLER, "invalid_room"),
    ("facetime--", m.FACETIME_GUEST_CALLER, "invalid_room"),
    (ROOM, "signed-but-not-a-handle", "invalid_caller"),
])
def test_armed_malformed_face_time_refuses_instead_of_falling_through(window, capsys, name, caller, reason):
    async def run():
        ctx = SimpleNamespace(room=SimpleNamespace(name=name), shutdown=Mock())
        gate = m._FaceTimeGreeting({})
        assert not await m._maybe_run_santa(ctx, {}, SimpleNamespace(), caller, gate, set())
        window.arm()
        capsys.readouterr()
        assert await m._maybe_run_santa(ctx, {}, SimpleNamespace(), caller, gate, set())
        ctx.shutdown.assert_called_once_with(reason="Santa session refused")

    asyncio.run(run())
    assert receipts(capsys) == [f"Santa refused reason={reason}"]


class PrivateGuardReached(Exception):
    pass


@pytest.mark.parametrize(("handle", "verified", "armed", "route"), [
    ("+15555550100", True, True, "santa"),
    ("+1 (555) 555-0100", True, True, "santa"),
    ("Guest@Example.test", True, True, "santa"),
    ("signed-but-not-a-handle", True, True, "reject"),
    ("guest@example.test", True, False, "guest"),
    ("joel@example.test", True, True, "private"),
    ("+15555550102", True, True, "allowlist"),
    ("+15555550100", False, True, "reject"),
])
def test_entrypoint_routes_verified_guest_and_announces_host_before_santa(monkeypatch, window, caplog, handle, verified, armed, route):
    caplog.set_level(logging.INFO)
    if armed:
        window.arm()
    lookup = Mock(side_effect=AssertionError("private lookup before Santa admission"))
    monkeypatch.setattr(m, "_gather_context_slow", lookup)
    monkeypatch.setattr(m, "_gather_context_fast", lookup)
    publish = AsyncMock()

    async def read_tag(_ctx, _cfg, _participant, greeting, *, job_started):
        assert isinstance(greeting, m._FaceTimeGreeting) and job_started <= asyncio.get_running_loop().time()
        assert handle.casefold() not in caplog.text.casefold()
        assert "facetime.caller" not in caplog.text
        await asyncio.sleep(0)
        publish.assert_awaited_once_with({"joelclaw.worker_host": "voice-test-host"})
        lookup.assert_not_called()

    monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock(side_effect=read_tag))
    monkeypatch.setattr(m, "_run_guest_session", default_guest := AsyncMock())
    monkeypatch.setattr(m, "prepare_facetime_audience", private := AsyncMock(side_effect=PrivateGuardReached))
    monkeypatch.setattr(m, "worker_host", lambda: "voice-test-host")
    config = {"security": {"allowed_callers": ["+15555550102"]}}
    if route == "private":
        config["facetime"] = {"joel_handles": ["joel@example.test"]}
    monkeypatch.setattr(m, "load_config", lambda: config)
    monkeypatch.setattr(m, "build_tts", Mock(side_effect=PrivateGuardReached))
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    monkeypatch.setattr(m, "_facetime_secret_cache", "test-key")
    identity, now = "facetime-bridge-test", int(time.time())
    claim = m.facetime_claim("test-key" if verified else "wrong-key", ROOM, identity, handle, now)
    participant = SimpleNamespace(sid="PA_test", identity=identity, kind=rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD,
                                  attributes={"facetime.caller": handle, "facetime.ts": str(now), "facetime.claim": claim})
    room = SimpleNamespace(name=ROOM, local_participant=SimpleNamespace(set_attributes=publish))
    ctx = SimpleNamespace(room=room, connect=AsyncMock(), shutdown=Mock(),
                          wait_for_participant=AsyncMock(return_value=participant))
    if route in ("private", "allowlist"):
        with pytest.raises(PrivateGuardReached):
            asyncio.run(m.entrypoint(ctx))
    else:
        asyncio.run(m.entrypoint(ctx))
    assert run_santa.await_count == int(route == "santa")
    assert ctx.shutdown.call_count == int(route == "reject")
    assert default_guest.await_count == int(route == "guest")
    assert private.await_count == int(route == "private")
    lookup.assert_not_called()


@pytest.mark.parametrize("broken", [True, False], ids=["unreadable-state", "missing-state"])
def test_broken_state_fails_closed_but_missing_file_is_unarmed(monkeypatch, window, capsys, broken):
    if broken:
        window.state_path.write_text("bad state containing sensitive text")
    monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock())

    async def run():
        ctx = SimpleNamespace(room=SimpleNamespace(name=ROOM), shutdown=Mock())
        assert await m._maybe_run_santa(ctx, {}, SimpleNamespace(), "guest@example.test", m._FaceTimeGreeting({}), set()) is broken
        assert ctx.shutdown.call_count == int(broken)
        run_santa.assert_not_awaited()

    asyncio.run(run())
    assert receipts(capsys) == (["Santa admission unavailable: window state unreadable"] if broken else [])


def job():
    participant = SimpleNamespace(identity="test-caller-12345678", sid="PA_test")
    room = SimpleNamespace(name=ROOM, is_recording=False, remote_participants={participant.identity: participant},
                           local_participant=SimpleNamespace(set_track_subscription_permissions=Mock(), set_attributes=AsyncMock(),
                                                            track_publications={}),
                           on=Mock(), off=Mock())
    listing = SimpleNamespace(rooms=[SimpleNamespace(name=room.name, active_recording=False)])
    api = SimpleNamespace(room=SimpleNamespace(list_rooms=AsyncMock(return_value=listing), delete_room=AsyncMock()))
    return participant, SimpleNamespace(room=room, api=api, shutdown=Mock()), listing


@pytest.mark.parametrize(("scenario", "reason"), [
    ("local_recording", "recording"), ("server_recording", "recording"),
    ("second_participant", "second_participant"), ("wrong_room", "listing_mismatch"),
])
def test_quiet_refusals_never_start_providers(monkeypatch, capsys, scenario, reason):
    participant, ctx, listing = job()
    if scenario == "local_recording":
        ctx.room.is_recording = True
    elif scenario == "server_recording":
        listing.rooms[0].active_recording = True
    elif scenario == "second_participant":
        ctx.room.remote_participants["other"] = SimpleNamespace(identity="other", sid="PA_other")
    else:
        listing.rooms[0].name = "wrong"
    monkeypatch.setattr(m, "_santa_stt", stt := Mock())
    monkeypatch.setattr(m.elevenlabs, "TTS", tts := Mock())

    async def run():
        await m._run_santa_session(ctx, {}, participant, m._FaceTimeGreeting({}))

    asyncio.run(run())
    stt.assert_not_called()
    tts.assert_not_called()
    ctx.shutdown.assert_called_once_with(reason="Santa session ended")
    if reason == "recording":
        ctx.api.room.delete_room.assert_awaited_once_with(m.api.DeleteRoomRequest(room=ROOM))
    else:
        ctx.api.room.delete_room.assert_not_awaited()
    assert ctx.room.on.call_args_list == ctx.room.off.call_args_list
    assert receipts(capsys) == [f"Santa refused reason={reason}"]


def test_unisolated_executor_refuses_before_audio(monkeypatch, capsys):
    participant, ctx, _ = job()
    monkeypatch.setattr(m.multiprocessing, "parent_process", lambda: None)
    prior = logging.root.manager.disable

    async def run():
        await m._run_santa_session(ctx, {}, participant, m._FaceTimeGreeting({}))

    asyncio.run(run())
    assert logging.root.manager.disable == prior
    ctx.room.on.assert_not_called()
    ctx.api.room.list_rooms.assert_not_awaited()
    ctx.shutdown.assert_called_once_with(reason="Santa session refused")
    assert receipts(capsys) == ["Santa refused reason=executor_not_isolated"]


def test_job_deadline_starts_before_the_opener(monkeypatch, capsys):
    participant, ctx, _ = job()
    monkeypatch.setattr(m, "AgentSession", factory := Mock())

    async def run():
        job_started = asyncio.get_running_loop().time() - m.SANTA_MAX_SECONDS
        await m._run_santa_session(ctx, {}, participant, m._FaceTimeGreeting({}), job_started=job_started)

    asyncio.run(run())
    factory.assert_not_called()
    ctx.api.room.delete_room.assert_awaited_once()
    assert receipts(capsys) == []


def test_pre_start_recording_signal_prevents_session_start(monkeypatch, capsys):
    participant, ctx, _ = job()
    handlers = {}
    ctx.room.on.side_effect = lambda name, fn: handlers.setdefault(name, fn)
    session = SimpleNamespace(on=Mock(), start=AsyncMock(), aclose=AsyncMock(), input=Mock(), output=Mock(), interrupt=Mock())

    def construct(**_):
        ctx.room.is_recording = True
        handlers["room_updated"]()
        return session

    monkeypatch.setattr(m, "AgentSession", construct)
    monkeypatch.setattr(m, "_santa_stt", Mock())
    monkeypatch.setattr(m, "_vad_for", Mock())
    monkeypatch.setattr(m.elevenlabs, "TTS", Mock())

    async def run():
        await m._run_santa_session(ctx, {}, participant, m._FaceTimeGreeting({}))

    asyncio.run(run())
    session.start.assert_not_called()
    session.aclose.assert_awaited_once()
    ctx.api.room.delete_room.assert_awaited_once()
    assert receipts(capsys) == ["Santa refused reason=recording"]


def test_santa_failure_reports_one_error_type_without_sdk_log_context(capsys):
    participant, ctx, _ = job()
    ctx.room.off.side_effect = OSError("sensitive teardown detail 1234567890")
    ctx.api.room.list_rooms.side_effect = RuntimeError("sensitive setup detail 1234567890")

    async def run():
        await m._run_santa_session(ctx, {}, participant, m._FaceTimeGreeting({}))

    asyncio.run(run())
    ctx.shutdown.assert_called_once_with(reason="Santa session ended")
    assert receipts(capsys) == ["Santa session error type=RuntimeError"]


def test_greeting_timeout_refuses_silently_without_dropping_room(monkeypatch, capsys):
    participant, ctx, _ = job()
    session = SimpleNamespace(on=Mock(), start=AsyncMock(), aclose=AsyncMock(), say=Mock(),
                              input=Mock(), output=Mock(), interrupt=Mock())
    monkeypatch.setattr(m, "AgentSession", Mock(return_value=session))
    monkeypatch.setattr(m, "_santa_stt", Mock())
    monkeypatch.setattr(m.elevenlabs, "TTS", Mock())
    monkeypatch.setattr(m, "_vad_for", Mock())

    async def run():
        gate = m._FaceTimeGreeting({"facetime": {"listen_timeout_s": 0.01}})
        with pytest.raises(TimeoutError):
            async with gate.timeout:
                await m._run_santa_session(ctx, {}, participant, gate)

    asyncio.run(run())
    session.say.assert_not_called()
    session.aclose.assert_awaited_once()
    ctx.api.room.delete_room.assert_not_awaited()
    assert receipts(capsys) == ["Santa refused reason=greeting_failed"]


def test_greeting_can_close_repeatedly_and_never_open():
    async def run():
        gate = m._FaceTimeGreeting({})
        gate.on_close()
        gate.on_close()
        assert not await gate.wait()
        gate.on_close()
        assert not await gate.wait()
        assert not gate.opener_queued

    asyncio.run(run())
