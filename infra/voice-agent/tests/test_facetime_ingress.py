import importlib
import sys

sys.path.insert(0, ".")
m = importlib.import_module("main")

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
