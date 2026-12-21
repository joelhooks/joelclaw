import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from livekit import rtc

import main as m


@pytest.mark.parametrize("route,selected", [
    ("inbound-facetime", True), ("inbound-sip", True), ("unmatched-sip", False),
    ("outbound-facetime", False), ("outbound-sip", False), ("public-sip", False),
    ("allowlisted-sip", False), ("joel-sip", False), ("own-number-sip", False),
])
def test_santa_admission_is_only_for_the_matching_guest_path(monkeypatch, tmp_path, route, selected):
    async def run():
        number = "+15555550111"
        window = m.santa_window.SantaWindow(tmp_path / "santa")
        window.arm("facetime")
        window.arm("sip", phone=number)
        monkeypatch.setattr(m.santa_window, "SantaWindow", lambda: window)
        monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock())
        ft = route.endswith("facetime")
        raw = m.FACETIME_GUEST_CALLER if route == "inbound-facetime" else number
        if route == "unmatched-sip":
            raw = "+15555550112"
        kind = rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD if ft else rtc.ParticipantKind.PARTICIPANT_KIND_SIP
        attributes = {} if ft else {"sip.phoneNumber": raw, "sip.ruleID": "test"}
        if route == "outbound-sip":
            attributes.pop("sip.ruleID")
        participant = SimpleNamespace(identity="test-caller", kind=kind, attributes=attributes)
        room_name = "facetime-test" if ft else "voice-test"
        if route == "public-sip":
            room_name = "pubcall-test"
        ctx = SimpleNamespace(room=SimpleNamespace(name=room_name), shutdown=Mock())
        greeting = m._FaceTimeGreeting({}) if ft else None
        allowlist = {m._normalize_caller(number)} if route == "allowlisted-sip" else set()
        monkeypatch.setenv("JOEL_PHONE_NUMBER", number if route == "joel-sip" else "")
        monkeypatch.setenv("TELNYX_PHONE_NUMBER", number if route == "own-number-sip" else "")
        assert await m._maybe_run_santa(ctx, {}, participant, raw, allowlist, greeting) is selected
        assert run_santa.await_count == int(selected)
        ctx.shutdown.assert_not_called()
        assert window.admit("facetime")  # Never consumed.
        assert window.admit("sip", phone=number) is (route != "inbound-sip")

    asyncio.run(run())


@pytest.mark.parametrize(("marker", "verified"), [
    ("+15555550100", True), ("+1 (555) 555-0100", True), ("+15555550100", False),
])
def test_inbound_marker_must_be_verified_before_santa_bypasses_guest_path(monkeypatch, tmp_path, marker, verified):
    window = m.santa_window.SantaWindow(tmp_path / "santa")
    window.arm("facetime")
    monkeypatch.setattr(m.santa_window, "SantaWindow", lambda: window)
    async def read_tag(*_):
        await asyncio.sleep(0)  # let the background participant attribute write land
        publish.assert_awaited_once_with({"joelclaw.worker_host": "voice-test-host"})

    monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock(side_effect=read_tag))
    monkeypatch.setattr(m, "_run_guest_session", default_guest := AsyncMock())
    monkeypatch.setattr(m, "worker_host", lambda: "voice-test-host")
    monkeypatch.setattr(m, "load_config", dict)
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    monkeypatch.setattr(m, "_facetime_secret_cache", "test-key")
    name, identity, now = "facetime-test", "facetime-bridge-test", int(time.time())
    claim = m.facetime_claim("test-key" if verified else "wrong-key", name, identity, marker, now)
    participant = SimpleNamespace(identity=identity, kind=rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD, attributes={
        "facetime.caller": marker, "facetime.ts": str(now), "facetime.claim": claim,
    })
    room = SimpleNamespace(name=name, local_participant=SimpleNamespace(set_attributes=(publish := AsyncMock())))
    ctx = SimpleNamespace(room=room, connect=AsyncMock(), shutdown=Mock(),
                          wait_for_participant=AsyncMock(return_value=participant))
    asyncio.run(m.entrypoint(ctx))
    assert run_santa.await_count == int(verified)
    assert ctx.shutdown.call_count == int(not verified)
    default_guest.assert_not_awaited()


@pytest.mark.parametrize("channel", ["facetime", "sip"])
@pytest.mark.parametrize("broken", [True, False], ids=["unreadable-state", "missing-state"])
def test_broken_state_fails_closed_but_missing_file_is_unarmed(monkeypatch, tmp_path, caplog, channel, broken):
    number = "+15555550111"
    window = m.santa_window.SantaWindow(tmp_path / "santa")
    window.arm(channel, phone=number)
    if broken:
        window.state_path.write_text("bad state containing sensitive text")
    else:
        window.state_path.unlink()  # Directory and lock exist, only the state file is missing.
    monkeypatch.setattr(m.santa_window, "SantaWindow", lambda: window)
    monkeypatch.setattr(m, "_run_santa_session", run_santa := AsyncMock())

    async def run():
        ft = channel == "facetime"
        kind = rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD if ft else rtc.ParticipantKind.PARTICIPANT_KIND_SIP
        participant = SimpleNamespace(kind=kind, attributes={"sip.ruleID": "test", "sip.phoneNumber": number})
        ctx = SimpleNamespace(room=SimpleNamespace(name="facetime-test" if ft else "sip-test"), shutdown=Mock())
        raw = m.FACETIME_GUEST_CALLER if ft else number
        greeting = m._FaceTimeGreeting({}) if ft else None
        assert await m._maybe_run_santa(ctx, {}, participant, raw, set(), greeting) is broken
        assert ctx.shutdown.call_count == int(broken)
        run_santa.assert_not_awaited()

    asyncio.run(run())
    assert [r.getMessage() for r in caplog.records if r.levelname == "ERROR"] == (
        ["Santa admission unavailable: window state unreadable"] if broken else []
    )
    assert "sensitive text" not in caplog.text


@pytest.mark.parametrize("recording", ["local", "server", "second-participant"])
def test_no_provider_session_in_a_recorded_or_shared_room(monkeypatch, recording):
    participant = SimpleNamespace(identity="test-caller", sid="PA_santa")
    participants = {participant.identity: participant}
    if recording == "second-participant":
        participants["other"] = SimpleNamespace(identity="other", sid="PA_other")
    room = SimpleNamespace(name="santa-test", is_recording=recording == "local", remote_participants=participants,
                           on=Mock(), off=Mock())
    api = SimpleNamespace(room=SimpleNamespace(list_rooms=AsyncMock(return_value=SimpleNamespace(rooms=[
        SimpleNamespace(name=room.name, active_recording=recording == "server"),
    ]))))
    ctx = SimpleNamespace(room=room, api=api, shutdown=Mock())
    monkeypatch.setattr(m, "_santa_stt", stt := Mock())
    monkeypatch.setattr(m.elevenlabs, "TTS", tts := Mock())
    asyncio.run(m._run_santa_session(ctx, {}, participant, None))
    stt.assert_not_called()
    tts.assert_not_called()
    ctx.shutdown.assert_called_once_with(reason="Santa session ended")
    assert room.on.call_args_list == room.off.call_args_list


def test_santa_failure_reports_one_error_type_after_logging_is_restored(caplog):
    participant = SimpleNamespace(identity="test-caller", sid="PA_santa")
    room = SimpleNamespace(name="santa-test", is_recording=False, remote_participants={participant.identity: participant},
                           on=Mock(), off=Mock(side_effect=OSError("sensitive teardown detail")))
    api = SimpleNamespace(room=SimpleNamespace(list_rooms=AsyncMock(side_effect=RuntimeError("sensitive setup detail"))))
    ctx = SimpleNamespace(room=room, api=api, shutdown=Mock())
    asyncio.run(m._run_santa_session(ctx, {}, participant, None))
    ctx.shutdown.assert_called_once_with(reason="Santa session ended")
    assert [r.getMessage() for r in caplog.records] == ["Santa session error type=RuntimeError"]
    assert "sensitive" not in caplog.text
