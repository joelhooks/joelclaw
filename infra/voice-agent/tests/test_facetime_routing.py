import pytest

import main as m
from test_facetime_ingress import IDENT, NOW, ROOM, SECRET, attrs


JOEL_EMAIL = "joel@example.com"
JOEL_NUMBER = "+15555550142"
OTHER_ALLOWED = "+15555550199"


@pytest.mark.parametrize(
    ("raw", "handles", "expected"),
    [
        ("Joel Hooks", [JOEL_EMAIL], (False, "", False)),
        ("joel1234567890@example.com", ["1234567890"], (False, "joel1234567890@example.com", False)),
        ("  JOEL@EXAMPLE.COM  ", ["  jOeL@EXAMPLE.COM  "], (True, JOEL_EMAIL, True)),
        (JOEL_EMAIL, [], (False, JOEL_EMAIL, False)),
        (JOEL_NUMBER, [], (True, "5555550142", False)),
        (JOEL_NUMBER, ["(555) 555-0142"], (True, "5555550142", True)),
        ("+1 (555) 555-0142", ["555.555.0142"], (True, "5555550142", True)),
        (JOEL_NUMBER, ["Joel 555-555-0142"], (True, "5555550142", False)),
        ("+1 234-567-890-123-456", ["+1234567890123456"], (False, "", False)),
        (OTHER_ALLOWED, [], (True, "5555550199", False)),
        ("+15555550112", [], (False, "5555550112", False)),
        ("+15555550100", [], (False, "5555550100", False)),
    ],
    ids=["name", "email-with-digits", "canonical-email", "no-email-handles", "joel-phone-locked",
         "configured-phone", "formatted-phone", "invalid-config-number", "16-digits", "allowlisted-phone",
         "unlisted-phone", "inbound-fiction-number"],
)
def test_signed_facetime_caller_routes_by_handle(monkeypatch, raw, handles, expected):
    monkeypatch.setenv("JOEL_PHONE_NUMBER", JOEL_NUMBER)
    monkeypatch.setattr(m, "_facetime_claim_secret", lambda: SECRET)
    monkeypatch.setattr(m.time, "time", lambda: NOW)
    cfg = {"facetime": {"joel_handles": handles}}
    caller_raw = m.resolve_caller_raw(ROOM, IDENT, attrs(caller=raw), True)

    assert caller_raw == raw
    assert m.facetime_caller_route(caller_raw, cfg, {"5555550142", "5555550199"}) == expected


def test_inbound_fiction_number_can_never_be_joel(monkeypatch):
    monkeypatch.setenv("JOEL_PHONE_NUMBER", "+15555550100")
    cfg = {"facetime": {"joel_handles": ["+1 (555) 555-0100"]}}
    for marker in ("+15555550100", "+1 (555) 555-0100"):
        assert m.facetime_caller_route(marker, cfg, {"5555550100"}) == (False, "5555550100", False)


def test_sip_does_not_gain_an_email_allowlist():
    raw = m.resolve_caller_raw("call-test", "sip_test", {"sip.phoneNumber": JOEL_EMAIL}, False)
    assert raw == JOEL_EMAIL
    assert m._caller_allowed(raw, {"5555550199"}) == (False, "")


@pytest.mark.parametrize(
    ("raw", "masked"),
    [(JOEL_NUMBER, "…0142"), ("+1 (555) 555-0142", "…0142"),
     (JOEL_EMAIL, "e:j…@example.com"), ("private handle", "<invalid>")],
)
def test_facetime_log_mask(raw, masked):
    assert m.mask_facetime_caller(raw) == masked
    assert raw not in masked
