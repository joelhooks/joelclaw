import importlib
import sys

import pytest

sys.path.insert(0, ".")
m = importlib.import_module("main")



@pytest.fixture(autouse=True)
def _isolated_secret(monkeypatch):
    """No test may lease a real key: on a host that holds facetime_claim_secret it would succeed and be cached."""
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    monkeypatch.delenv(m.FACETIME_CLAIM_SECRET_ENV, raising=False)

    def no_lease(argv, **kw):
        if argv and argv[0] == "secrets":
            return m.subprocess.CompletedProcess(argv, 1, stdout="", stderr="leasing is stubbed in tests")
        raise AssertionError(f"unexpected subprocess in FaceTime tests: {argv!r}")

    monkeypatch.setattr(m.subprocess, "run", no_lease)


SECRET = "test-secret-not-real"
ROOM, IDENT, JOEL, OTHER, NOW = "facetime-abc", "facetime-bridge-mini", "+15555550100", "+15555550199", 1_800_000_000


def attrs(caller=JOEL, ts=NOW, secret=SECRET, room=ROOM, ident=IDENT, **over):
    a = {"facetime.caller": caller, "facetime.ts": str(ts),
         "facetime.claim": m.facetime_claim(secret, room, ident, caller, ts)}
    a.update(over)
    return a


def fc(a, room=ROOM, ident=IDENT, standard=True, secret=SECRET, now=NOW):
    return m.facetime_caller(room, ident, a, standard, secret=secret, now=now)


def test_valid_claim_yields_caller():
    assert fc(attrs()) == JOEL
    assert fc(attrs(caller=OTHER)) == OTHER


def test_forged_or_mismatched_claim_rejected():
    assert fc(attrs(secret="wrong")) is None                      # LiveKit key holder without the claim secret
    assert fc(attrs(**{"facetime.caller": OTHER})) is None         # caller swapped after signing
    assert fc(attrs(room="facetime-other")) is None                # claim replayed into another room
    assert fc(attrs(ident="facetime-bridge-evil")) is None         # claim replayed by another identity
    assert fc(attrs(**{"facetime.claim": "00" * 32})) is None


def test_expired_or_future_claim_rejected():
    assert fc(attrs(ts=NOW - 121)) is None
    assert fc(attrs(ts=NOW + 121)) is None
    assert fc(attrs(ts=NOW - 119)) == JOEL


def test_missing_pieces_fail_closed():
    for k in ("facetime.caller", "facetime.claim", "facetime.ts"):
        a = attrs(); a.pop(k)
        assert fc(a) is None
    assert fc(attrs(**{"facetime.ts": "nope"})) is None
    assert fc(attrs(), secret="") is None                           # agent without the secret: no FaceTime callers
    assert fc(attrs(), ident="someone") is None
    assert fc(attrs(), standard=False) is None                       # SIP participant can't be a bridge
    assert fc(attrs(), room="voice-_5555550100_x") is None


def test_facetime_room_never_falls_back(monkeypatch):
    monkeypatch.delenv(m.FACETIME_CLAIM_SECRET_ENV, raising=False)
    # A SIP-style attribute or a caller-shaped room name must not leak through in a facetime- room.
    a = {"sip.phoneNumber": JOEL}
    assert m.resolve_caller_raw("facetime-_5555550100_x", IDENT, a, True) == ""
    assert m.resolve_caller_raw("facetime-_5555550100_x", IDENT, attrs(), True) == ""   # no secret in env


def test_resolve_uses_env_secret(monkeypatch):
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, SECRET)
    monkeypatch.setattr(m.time, "time", lambda: NOW)
    assert m.resolve_caller_raw(ROOM, IDENT, attrs(), True) == JOEL


def test_phone_path_unchanged():
    assert m.resolve_caller_raw("voice-x", "sip_1", {"sip.phoneNumber": " +15555550100 "}, False) == "+15555550100"
    assert m.resolve_caller_raw("voice-_5555550100_abc", "sip_1", {}, False) == m._extract_caller("voice-_5555550100_abc")


def test_facetime_room_is_never_outbound_trusted():
    for sip in (False, True):
        assert m.call_is_outbound(ROOM, attrs(), sip) is False
        assert m.call_is_outbound(ROOM, {"sip.phoneNumber": JOEL, "sip.trunkID": "x"}, sip) is False


def test_no_canary_for_facetime():
    did = m._normalize_caller("+15555550123")
    assert m.is_synthetic_canary("facetime-abc", did, did) is False
    assert m.is_synthetic_canary("voice-_5555550123_x", did, did) is True
    assert m.is_synthetic_canary("voice-x", did, "") is False


def test_facetime_unknown_number_goes_guest_and_joel_stays_locked():
    allow = {m._normalize_caller(JOEL)}
    ok, _ = m._caller_allowed(OTHER, allow)
    assert ok is False                                                # not allowlisted -> guest session branch
    ok, _ = m._caller_allowed(JOEL, allow)
    assert ok is True
    assert m.call_is_outbound(ROOM, attrs(), False) is False          # still inbound-locked: no context, call-back gate applies


def test_malformed_claim_and_ts_reject_without_raising():
    for claim in ("é" * 64, "AB" * 32, "ab" * 31, "ab" * 33, " " + "ab" * 32):
        assert fc(attrs(**{"facetime.claim": claim})) is None
    for ts in ("9" * 400, "1e9", "-5", "+1800000000", " 1800000000", "1800000000.0", ""):
        assert fc(attrs(**{"facetime.ts": ts})) is None
    assert fc(attrs(), now=float(NOW) + 0.5) == JOEL                    # float clock


def test_separator_and_nul_rejected_on_both_ends():
    import pytest
    for bad in ("+1555\n5550100", "+1555\x005550100", "+1555é"):
        with pytest.raises(ValueError):
            m.facetime_claim(SECRET, ROOM, IDENT, bad, NOW)
        a = {"facetime.caller": bad, "facetime.ts": str(NOW), "facetime.claim": "ab" * 32}
        assert fc(a) is None
    with pytest.raises(ValueError):
        m.facetime_claim(SECRET, "facetime-a\nb", IDENT, JOEL, NOW)
    assert fc(attrs(), room="facetime-a\nb") is None


def test_secret_leaves_environ_and_tool_env(monkeypatch):
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, SECRET)
    m._facetime_scrub_env()
    assert m.FACETIME_CLAIM_SECRET_ENV not in m.os.environ
    assert m._facetime_claim_secret() == SECRET
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, "leaked")
    assert m.FACETIME_CLAIM_SECRET_ENV not in m._tool_env()


def test_failed_lease_is_not_cached_and_yields_nothing(monkeypatch):
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    monkeypatch.delenv(m.FACETIME_CLAIM_SECRET_ENV, raising=False)
    calls = []
    def fake_run(argv, **kw):
        calls.append(kw.get("env", {}))
        return m.subprocess.CompletedProcess(argv, 1, stdout='{"error":"denied"}', stderr="")
    monkeypatch.setattr(m.subprocess, "run", fake_run)
    assert m._facetime_claim_secret() == ""
    assert m._facetime_claim_secret() == ""
    assert len(calls) == 2 and all(m.FACETIME_CLAIM_SECRET_ENV not in e for e in calls)


def test_credential_file_wins_over_env(monkeypatch, tmp_path):
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    (tmp_path / "facetime_claim_secret").write_text(SECRET + "\n")
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, "from-env")
    assert m._facetime_claim_secret() == SECRET
    assert m.FACETIME_CLAIM_SECRET_ENV not in m.os.environ


def test_credential_file_missing_or_empty_falls_through(monkeypatch, tmp_path):
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))          # no file
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, "from-env")
    assert m._facetime_claim_secret() == "from-env"
    (tmp_path / "facetime_claim_secret").write_text("  \n")            # empty file is ignored
    monkeypatch.setattr(m, "_facetime_secret_cache", None)
    monkeypatch.setenv(m.FACETIME_CLAIM_SECRET_ENV, "from-env")
    assert m._facetime_claim_secret() == "from-env"
