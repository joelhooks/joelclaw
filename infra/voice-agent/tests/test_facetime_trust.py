import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

import main as m
from test_facetime_ingress import IDENT, NOW, ROOM, SECRET, attrs
from test_facetime_routing import JOEL_EMAIL, JOEL_NUMBER, OTHER_ALLOWED


STANDARD = m.rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD
SIP = m.rtc.ParticipantKind.PARTICIPANT_KIND_SIP
AGENT = m.rtc.ParticipantKind.PARTICIPANT_KIND_AGENT


@pytest.mark.parametrize(
    ("room_name", "caller_raw", "verified", "trusted"),
    [(ROOM, JOEL_NUMBER, True, True), (ROOM, OTHER_ALLOWED, False, False),
     (ROOM, "", True, False), ("call-abc", JOEL_NUMBER, True, False)],
    ids=["verified-joel", "other-caller", "no-claim", "phone"],
)
def test_facetime_call_trusted(room_name, caller_raw, verified, trusted):
    assert m.facetime_call_trusted(room_name, caller_raw, verified) is trusted


def _tampered_claim():
    claim = attrs(caller=JOEL_NUMBER)
    good = claim["facetime.claim"]
    claim["facetime.claim"] = ("0" if good[0] != "0" else "1") + good[1:]
    return claim


@pytest.mark.parametrize(
    ("room_name", "identity", "claim", "age", "allowed", "expected"),
    [
        (ROOM, IDENT, attrs(caller=JOEL_NUMBER), 119, set(), (JOEL_NUMBER, True, True)),
        (ROOM, IDENT, attrs(caller=JOEL_NUMBER), 121, set(), ("", False, False)),
        (ROOM, IDENT, _tampered_claim(), 0, set(), ("", False, False)),
        ("facetime-other", IDENT, attrs(caller=JOEL_NUMBER), 0, set(), ("", False, False)),
        (ROOM, "facetime-bridge-other", attrs(caller=JOEL_NUMBER), 0, set(), ("", False, False)),
        (ROOM, IDENT, attrs(caller=OTHER_ALLOWED, **{"facetime.caller": JOEL_NUMBER}), 0, set(), ("", False, False)),
        (ROOM, IDENT, attrs(caller=OTHER_ALLOWED), 0, {"5555550199"}, (OTHER_ALLOWED, True, False)),
        (ROOM, IDENT, attrs(caller="+15555550112"), 0, set(), ("+15555550112", False, False)),
    ],
    ids=["fresh", "expired", "flipped-digit", "wrong-room", "different-bridge", "caller-changed",
         "allowlisted-non-joel", "unlisted"],
)
def test_signed_facetime_phone_caller(monkeypatch, room_name, identity, claim, age, allowed, expected):
    monkeypatch.setenv("JOEL_PHONE_NUMBER", JOEL_NUMBER)
    claim_caller = m.facetime_caller(room_name, identity, claim, True, secret=SECRET, now=NOW + age)
    caller_raw = claim_caller or ""
    cfg = {"facetime": {"joel_handles": [JOEL_NUMBER]}}
    caller_allowed, caller, verified = m.facetime_caller_route(caller_raw, cfg, allowed)
    if not verified:
        assert m._caller_allowed(caller_raw, allowed)[0] is caller_allowed
    assert (caller_raw, caller_allowed, m.facetime_call_trusted(room_name, caller_raw, verified)) == expected
    if caller_raw:
        assert caller  # a valid unlisted handle goes guest, not rejection


def test_phone_trust_is_unchanged():
    attrs = {"sip.trunkID": m.OUTBOUND_TRUNK_ID, "sip.phoneNumber": JOEL_NUMBER}
    assert not m.call_is_outbound("call-abc", attrs, True, JOEL_NUMBER)
    assert not m.facetime_call_trusted("call-abc", JOEL_NUMBER, True)
    assert m.call_is_outbound(m.OUTBOUND_ROOM_PREFIX + "abc", attrs, True, JOEL_NUMBER)


def test_facetime_trust_audit_masks_phone():
    assert m.facetime_trust_audit(ROOM, JOEL_NUMBER, NOW) == (
        "FaceTime trusted: room=facetime-abc caller=…0142 claim_expires=2027-01-15T08:02:00+00:00"
    )


def test_room_reservation_expires_and_prunes(monkeypatch, tmp_path):
    path = tmp_path / "facetime-trusted.json"
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", path)
    assert m.reserve_facetime_trust(ROOM, NOW, now=NOW)
    assert not m.reserve_facetime_trust(ROOM, NOW + 299, now=NOW + 299)
    assert m.reserve_facetime_trust("facetime-new", NOW + 301, now=NOW + 301)
    assert json.loads(path.read_text()) == {"facetime-new": {"claim_ts": NOW + 301, "reserved_at": NOW + 301}}
    assert m.reserve_facetime_trust(ROOM, NOW + 301, now=NOW + 301)


@pytest.mark.parametrize("contents", ["", "{oops", "null", '{"facetime-old": {"claim_ts": 12}}'])
def test_corrupt_reservation_file_fails_closed(monkeypatch, tmp_path, contents):
    path = tmp_path / "facetime-trusted.json"
    path.write_text(contents)
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", path)
    assert not m.reserve_facetime_trust(ROOM, NOW, now=NOW)
    assert path.read_text() == contents


def test_unavailable_reservation_lock_fails_closed(monkeypatch, tmp_path):
    path = tmp_path / "facetime-trusted.json"
    path.with_suffix(".lock").mkdir()
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", path)
    assert not m.reserve_facetime_trust(ROOM, NOW, now=NOW)
    assert not path.exists()


def test_reservation_denied_while_another_job_holds_lock(monkeypatch, tmp_path):
    path = tmp_path / "facetime-trusted.json"
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", path)
    delays = []
    monkeypatch.setattr(m.time, "sleep", delays.append)
    with path.with_suffix(".lock").open("a") as lock:
        m.fcntl.flock(lock, m.fcntl.LOCK_EX)
        assert not m.reserve_facetime_trust(ROOM, NOW, now=NOW)
        assert delays == [0.05] * 10
        assert not path.exists()
    assert m.reserve_facetime_trust(ROOM, NOW, now=NOW)


def test_reservation_retries_transient_lock_contention(monkeypatch, tmp_path):
    path = tmp_path / "facetime-trusted.json"
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", path)
    with path.with_suffix(".lock").open("a") as lock:
        m.fcntl.flock(lock, m.fcntl.LOCK_EX)
        monkeypatch.setattr(m.time, "sleep", lambda _: m.fcntl.flock(lock, m.fcntl.LOCK_UN))
        assert m.reserve_facetime_trust(ROOM, NOW, now=NOW)


@pytest.mark.parametrize(
    ("roster", "clean"), [
        ([(IDENT, "first")], True),
        ([(IDENT, "second")], False),
        ([(IDENT, "first"), (IDENT, "second")], False),
        ([(IDENT, "first"), ("other", "third")], False),
        ([], False),
    ],
)
def test_facetime_room_clean(roster, clean):
    participants = [SimpleNamespace(identity=identity, sid=sid) for identity, sid in roster]
    assert m.facetime_room_clean(participants, IDENT, "first") is clean


class _ReachedSession(Exception):
    pass


@pytest.mark.parametrize(
    "reason", ["trusted", "phone-configured", "phone-not-configured", "permissions-failed",
               "server-extra", "local-extra", "server-replacement", "local-replacement", "roster-error",
               "room-reused", "tampered", "invalid-handle", "inbound-guest", "startup-join", "listening-join",
               "post-start-join", "replacement-join", "normal-hang-up", "join-back-close-failed",
               "session-close", "close-failed"],
)
def test_entrypoint_facetime_audience(monkeypatch, tmp_path, caplog, reason):
    late_publish = reason in ("post-start-join", "close-failed")
    normal_hangup = reason in ("normal-hang-up", "join-back-close-failed")
    late_context = reason in ("replacement-join", "session-close")
    full_session = late_context or normal_hangup
    expected_trust = late_publish or full_session or reason in ("trusted", "phone-configured", "listening-join")
    events = []
    watchers = {}
    shutdown_reasons = []
    shutdown_callbacks = []
    cfg = {"facetime": {"joel_handles": [JOEL_EMAIL]}, "security": {"allowed_callers": [JOEL_NUMBER]}}
    attrs_for_call = attrs(caller=JOEL_EMAIL)
    if reason in ("phone-configured", "phone-not-configured"):
        cfg["facetime"]["joel_handles"] = ["(555) 555-0142"] if reason == "phone-configured" else []
        attrs_for_call = attrs(caller=JOEL_NUMBER)
    elif reason == "tampered":
        attrs_for_call["facetime.caller"] = "someone-else@example.com"
        attrs_for_call["facetime.heard"] = "speech"
    elif reason == "invalid-handle":
        attrs_for_call = attrs(caller="Private Name 5555550142")
    elif reason == "inbound-guest":
        cfg["facetime"]["joel_handles"].append("+15555550100")
        cfg["security"]["allowed_callers"].append("+15555550100")
        attrs_for_call = attrs(caller="+15555550100")
    disconnect_reason = (m.rtc.DisconnectReason.DUPLICATE_IDENTITY if reason == "replacement-join"
                         else m.rtc.DisconnectReason.CLIENT_INITIATED)
    bridge = SimpleNamespace(sid="bridge-sid", identity=IDENT, kind=STANDARD, attributes=attrs_for_call,
                             disconnect_reason=disconnect_reason)
    extra = SimpleNamespace(sid="extra-sid", identity="unrelated-sip", kind=SIP)
    replacement = SimpleNamespace(sid="replacement-sid", identity=IDENT, kind=STANDARD)
    other_agent = SimpleNamespace(sid="agent-sid", identity="other-agent", kind=AGENT)
    worker = SimpleNamespace(sid="worker-sid", identity="worker", kind=AGENT)
    remotes = {IDENT: bridge}
    if reason == "local-extra":
        remotes[extra.identity] = extra
    elif reason == "local-replacement":
        remotes[IDENT] = replacement

    async def list_participants(req):
        events.append("list")
        assert req.room == ROOM
        if reason == "roster-error":
            raise RuntimeError("test roster failure")
        roster = [worker, replacement if reason == "server-replacement" else bridge]
        if reason == "server-extra":
            roster.append(other_agent)
        return SimpleNamespace(participants=roster)

    def restrict(*, allow_all_participants, participant_permissions):
        assert allow_all_participants is False
        if not participant_permissions:
            assert all(p.track.muted for p in publications.values())
            events.append("revoke")
            return
        events.append("restrict")
        assert len(participant_permissions) == 1
        assert participant_permissions[0].participant_identity == IDENT
        assert participant_permissions[0].allow_all is True
        if reason == "permissions-failed":
            raise RuntimeError("test permissions failure")

    async def connect():
        pass

    async def wait_for_participant():
        return bridge

    def shutdown(*, reason):
        events.append("shutdown")
        shutdown_reasons.append(reason)

    track = SimpleNamespace(muted=False)

    def mute():
        track.muted = True
        events.append("mute")

    track.mute = mute
    publication = SimpleNamespace(kind=m.rtc.TrackKind.KIND_AUDIO, track=track)
    publications = {} if late_publish or reason == "startup-join" else {"audio": publication}
    publish_gate = asyncio.Event()
    publish_task = None
    close_started = asyncio.Event()
    allow_close = asyncio.Event()
    probe_started = asyncio.Event()
    release_probe = asyncio.Event()
    session_started = asyncio.Event()
    close_task = None
    session = None
    ctx = SimpleNamespace(
        connect=connect,
        wait_for_participant=wait_for_participant,
        shutdown=shutdown,
        add_shutdown_callback=shutdown_callbacks.append,
        api=SimpleNamespace(room=SimpleNamespace(list_participants=list_participants)),
        room=SimpleNamespace(
            name=ROOM, remote_participants=remotes,
            local_participant=SimpleNamespace(
                sid=worker.sid, set_track_subscription_permissions=restrict, track_publications=publications,
            ),
            on=lambda event, cb: watchers.update({event: cb}),
        ),
    )

    async def publish_late_audio():
        await publish_gate.wait()
        publications["late-audio"] = publication
        events.append("published")

    class FakeSession:
        def __init__(self, **_):
            nonlocal session
            session = self
            self.handlers = {}
            self.closed = False
            self.close_lock = asyncio.Lock()
            self.input = SimpleNamespace(set_audio_enabled=lambda enabled: setattr(self, "input_enabled", enabled))
            self.output = SimpleNamespace(set_audio_enabled=lambda enabled: setattr(self, "output_enabled", enabled))

        def on(self, event):
            def register(handler):
                self.handlers.setdefault(event, []).append(handler)
                return handler
            return register

        async def start(self, *, agent, room, room_options=None):
            nonlocal publish_task
            if full_session:
                # The SDK registers its own close callback alongside the join-back.
                ctx.add_shutdown_callback(self.aclose)
            events.append("start")
            assert room is ctx.room
            assert room_options.participant_identity == IDENT
            assert room_options.text_input is False
            guarded_start = expected_trust or reason == "startup-join"
            assert agent.trusted is guarded_start
            if guarded_start:
                assert room_options.text_output is False
                assert room_options.close_on_disconnect is False
                if reason == "startup-join":
                    watchers["participant_connected"](extra)
                    assert not track.muted
                    publications["late-audio"] = publication
                elif late_publish:
                    publish_task = asyncio.create_task(publish_late_audio())
            if reason not in ("startup-join", "listening-join"):
                agent.greeting.forward(m.stt.SpeechEvent(
                    type=m.stt.SpeechEventType.FINAL_TRANSCRIPT,
                    alternatives=[m.stt.SpeechData(language="en", text="Hello")],
                ))
            session_started.set()

        async def aclose(self):
            nonlocal close_task
            async with self.close_lock:
                if self.closed:
                    return
                close_task = asyncio.current_task()
                close_started.set()
                if full_session:
                    await allow_close.wait()
                if late_publish:
                    # Model a RoomIO publication already in flight as close starts.
                    publish_gate.set()
                    await publish_task
                    if reason == "close-failed":
                        events.append("close-error")
                        raise RuntimeError("test close failure")
                else:
                    await asyncio.sleep(0)
                    if reason != "session-close":
                        assert track.muted
                self.closed = True
                events.append("closed")
                for handler in self.handlers["close"]:
                    handler(None)

        def generate_reply(self, *, user_input, allow_interruptions):
            assert full_session and allow_interruptions is False

        def interrupt(self, *, force):
            assert force is True
            assert self.input_enabled is False and self.output_enabled is False
            events.append("interrupt")

    update_chat_ctx = AsyncMock()

    class FakeAgent:
        tools = []
        actions = []

        def __init__(self, *_, **__):
            self.chat_ctx = Mock()
            self.update_chat_ctx = update_chat_ctx

        async def update_tools(self, _):
            pass

    async def guest(_, __, caller, *, greeting, bridge_identity):
        events.append("guest")
        assert caller == "5555550100"
        assert greeting is not None and bridge_identity == IDENT
        raise _ReachedSession

    def track_start(*_):
        if not full_session:
            raise _ReachedSession

    for name in ("_announce_worker", "_facetime_scrub_env", "_arm_cover", "build_tts", "build_llm",
                 "_vad_for", "_turn_handling_options"):
        monkeypatch.setattr(m, name, lambda *_, **__: None)
    slow_probe = Mock(return_value="")
    monkeypatch.setattr(m, "_gather_context_fast", lambda _: "")
    monkeypatch.setattr(m, "_gather_context_slow", slow_probe)
    if late_context:
        to_thread = asyncio.to_thread

        async def delay_probe(func, *args, **kwargs):
            if func is slow_probe:
                probe_started.set()
                await release_probe.wait()
                return "private slow context"
            return await to_thread(func, *args, **kwargs)

        monkeypatch.setattr(m.asyncio, "to_thread", delay_probe)
    monkeypatch.setattr(m, "FACETIME_TRUST_STATE", tmp_path / "facetime-trusted.json")
    monkeypatch.setattr(m, "load_config", lambda: cfg)
    monkeypatch.setenv("JOEL_PHONE_NUMBER", JOEL_NUMBER)
    monkeypatch.setattr(m, "_facetime_claim_secret", lambda: SECRET)
    monkeypatch.setattr(m.time, "time", lambda: NOW)
    monkeypatch.setattr(m, "_run_guest_session", guest)
    monkeypatch.setattr(m, "AgentSession", FakeSession)
    monkeypatch.setattr(m, "_FaceTimePrivateAgent", FakeAgent)
    monkeypatch.setattr(m.deepgram, "STT", lambda: None)
    monkeypatch.setattr(m.call_tracker, "track_session_start", track_start)
    monkeypatch.setattr(m.call_tracker, "track_session_end", Mock())
    monkeypatch.setattr(m.call_tracker, "start_heartbeat", Mock())
    monkeypatch.setattr(m.voice_snapshot, "read", lambda: object())
    monkeypatch.setattr(m.voice_snapshot, "age_seconds", lambda _: 0)
    monkeypatch.setattr(m.voice_snapshot, "mail_offered_seq", lambda: 0)
    monkeypatch.setattr(m.ratking_cli, "peek", lambda *_: SimpleNamespace(ok=False))
    save_transcript = Mock(return_value="test-transcript.md")
    history = Mock(return_value=["Joel: Test phrase"])
    send_join_back, send_locked_note = Mock(), Mock()
    monkeypatch.setattr(m, "_save_call_transcript", save_transcript)
    monkeypatch.setattr(m, "_history_lines", history)
    monkeypatch.setattr(m, "_send_join_back", send_join_back)
    monkeypatch.setattr(m, "_send_locked_note", send_locked_note)
    if reason == "room-reused":
        assert m.reserve_facetime_trust(ROOM, NOW)

    async def run():
        if reason == "listening-join":
            call = asyncio.create_task(m.entrypoint(ctx))
            await asyncio.wait_for(session_started.wait(), 1)
            watchers["participant_connected"](extra)
            await asyncio.wait_for(call, 1)
            await close_task
            assert "FaceTime caller spoke" not in caplog.text
            assert "FaceTime no caller speech" not in caplog.text
            return
        if reason in ("startup-join", "tampered", "invalid-handle") or full_session:
            await m.entrypoint(ctx)
        else:
            with pytest.raises(_ReachedSession):
                await m.entrypoint(ctx)
        if expected_trust:
            assert events == ["list", "restrict", "start"]
            assert "acknowledged=false best_effort=true" in caplog.text
            assert caplog.text.count("FaceTime trusted: room=") == 1
            masked_caller = "…0142" if reason == "phone-configured" else "e:j…@example.com"
            assert f"caller={masked_caller}" in caplog.text
            if late_context:
                await asyncio.wait_for(probe_started.wait(), 1)
            if reason == "session-close":
                allow_close.set()
                await session.aclose()
                release_probe.set()
                await asyncio.wait_for(session._joelclaw_inject_task, 1)
                update_chat_ctx.assert_not_awaited()
                return
            watchers["participant_connected"](bridge)
            watchers["participant_disconnected"](extra)
            assert shutdown_reasons == []
            if full_session:
                # rtc 1.1.21 can drop the duplicate's connect event while the
                # old identity is registered. Its disconnect is enough to stop.
                watchers["participant_disconnected"](bridge)
                await asyncio.wait_for(close_started.wait(), 1)
                assert len(shutdown_callbacks) == 2
                if late_context:
                    # Revoke has run, but the SDK close event is still blocked.
                    release_probe.set()
                    await asyncio.wait_for(session._joelclaw_inject_task, 1)
                    save_transcript.assert_not_called()
                    update_chat_ctx.assert_not_awaited()
                if reason == "join-back-close-failed":
                    # The first close saved the transcript. A retry failure must
                    # not discard the join-back that is already ready to send.
                    allow_close.set()
                    await asyncio.wait_for(close_task, 1)
                    session.aclose = AsyncMock(side_effect=RuntimeError("test retry failure"))
                    await shutdown_callbacks[1]()
                    session.aclose.assert_awaited_once()
                    return
                # Make shutdown callbacks start while the guard holds the SDK close lock.
                async def invoke(callback, started):
                    started.set()
                    await callback()

                started = [asyncio.Event() for _ in shutdown_callbacks]
                callbacks = asyncio.gather(*(invoke(cb, flag) for cb, flag in zip(shutdown_callbacks, started)))
                for flag in started:
                    await asyncio.wait_for(flag.wait(), 1)
                save_transcript.assert_not_called()
                send_join_back.assert_not_called()
                allow_close.set()
                await asyncio.wait_for(callbacks, 1)
                await asyncio.wait_for(close_task, 1)
                save_transcript.assert_called_once()
            else:
                watchers["participant_connected"](extra)
                # A subsequent disconnect notification must not initiate a second close.
                watchers["participant_disconnected"](bridge)
                await asyncio.sleep(0)
                assert close_started.is_set(), "join must schedule session.aclose"
                await close_task

    asyncio.run(run())

    if normal_hangup:
        send_join_back.assert_called_once_with(ROOM, "test-transcript.md", history.return_value, [],
                                                {"eou": [], "llm": [], "tts": []})
    else:
        send_join_back.assert_not_called()
    send_locked_note.assert_not_called()
    if reason in ("tampered", "invalid-handle"):
        assert shutdown_callbacks == []

    if reason == "session-close":
        assert events == ["list", "restrict", "start", "closed"]
        assert shutdown_reasons == []
        save_transcript.assert_called_once()
    elif expected_trust or reason == "startup-join":
        tail = {
            "startup-join": ["revoke", "interrupt", "shutdown", "mute", "closed", "mute"],
            "post-start-join": ["revoke", "interrupt", "shutdown", "published", "closed", "mute"],
            "close-failed": ["revoke", "interrupt", "shutdown", "published", "close-error", "mute"],
        }.get(reason, ["mute", "revoke", "interrupt", "shutdown", "closed", "mute"])
        assert events == ["list", "restrict", "start", *tail]
        assert all(p.track.muted for p in publications.values())
        if full_session:
            assert shutdown_reasons == ["bridge disconnected from trusted FaceTime room"]
            (notice,) = [r for r in caplog.records if "FaceTime trusted session ended:" in r.message]
            assert "admitted bridge disconnected" in notice.message
            assert notice.levelname == ("INFO" if normal_hangup else "WARNING")
        else:
            assert shutdown_reasons == ["extra participant in trusted FaceTime room"]
            assert "FaceTime trusted session ended: extra participant kind=" in caplog.text
        assert extra.identity not in caplog.text
        if reason == "close-failed":
            assert "FaceTime session close failed: error_kind=RuntimeError" in caplog.text
    else:
        slow_probe.assert_not_called()
        assert not watchers
        assert "FaceTime trusted:" not in caplog.text
        assert events == {
            "inbound-guest": ["guest"],
            "tampered": ["shutdown"],
            "invalid-handle": ["shutdown"],
            "phone-not-configured": ["start"],
            "permissions-failed": ["list", "restrict", "start"],
            "room-reused": ["list", "restrict", "start"],
        }.get(reason, ["list", "start"])
        if reason in ("tampered", "invalid-handle"):
            assert shutdown_reasons == ["invalid FaceTime caller"]
            assert "FaceTime bridge heard caller speech" not in caplog.text
        if reason == "permissions-failed":
            assert not m.FACETIME_TRUST_STATE.exists()
        if reason == "phone-not-configured":
            assert "Call trust: inbound-locked" in caplog.text
    assert JOEL_EMAIL not in caplog.text
    assert JOEL_NUMBER not in caplog.text
    assert "someone-else@example.com" not in caplog.text
    assert "Private Name 5555550142" not in caplog.text
    assert attrs_for_call["facetime.claim"] not in caplog.text


@pytest.mark.parametrize("disconnect_reason", [None, *m.rtc.DisconnectReason.values()])
def test_admitted_bridge_disconnect_stops_media(monkeypatch, disconnect_reason):
    async def run():
        watchers = {}
        bridge = SimpleNamespace(sid="bridge-sid", identity=IDENT, disconnect_reason=disconnect_reason)
        track = Mock()
        local = SimpleNamespace(
            sid="local-sid", set_track_subscription_permissions=Mock(),
            track_publications={"audio": SimpleNamespace(kind=m.rtc.TrackKind.KIND_AUDIO, track=track)},
        )
        room = SimpleNamespace(name=ROOM, local_participant=local, remote_participants={IDENT: bridge},
                               on=lambda event, callback: watchers.update({event: callback}))
        ctx = SimpleNamespace(room=room, shutdown=Mock(), api=SimpleNamespace(room=SimpleNamespace(
            list_participants=AsyncMock(return_value=SimpleNamespace(participants=[local, bridge])),
        )))
        monkeypatch.setattr(m.time, "time", lambda: NOW)
        monkeypatch.setattr(m, "reserve_facetime_trust", lambda *_: True)
        audience = await m.prepare_facetime_audience(ctx, IDENT, bridge.sid, NOW)
        assert audience is not None and audience.bridge_sid == bridge.sid
        session = Mock(aclose=AsyncMock())
        audience.session = session

        watchers["participant_disconnected"](bridge)
        assert audience.stopped.is_set()
        assert audience.suppress_join_back == (disconnect_reason == m.rtc.DisconnectReason.DUPLICATE_IDENTITY)
        track.mute.assert_called_once()
        local.set_track_subscription_permissions.assert_called_with(
            allow_all_participants=False, participant_permissions=[],
        )
        session.input.set_audio_enabled.assert_called_once_with(False)
        session.output.set_audio_enabled.assert_called_once_with(False)
        session.interrupt.assert_called_once_with(force=True)
        ctx.shutdown.assert_called_once_with(reason="bridge disconnected from trusted FaceTime room")
        await asyncio.wait_for(audience.close_task, 1)
        session.aclose.assert_awaited_once()

    asyncio.run(run())
