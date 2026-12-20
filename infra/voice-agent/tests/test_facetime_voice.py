import pytest

import main as m
from test_facetime_ingress import IDENT, JOEL, NOW, ROOM, SECRET, attrs


VOICE_ID = "DYkrAHD8iwork3YSUBbs"
DEFAULT_VOICE_ID = "default-voice"


def test_verified_facetime_changes_only_the_voice_id():
    tts = {"voice_id": DEFAULT_VOICE_ID, "model": "eleven_turbo_v2_5", "stability": 0.6}
    cfg = {
        "tts": tts.copy(),
        "facetime": {"tts": {"voice_id": VOICE_ID}},
        "agent": {"name": "ShitRat"},
    }

    result = m.call_tts_cfg(cfg, "facetime-abc", True)

    assert result == {**cfg, "tts": {**tts, "voice_id": VOICE_ID}}
    assert cfg["tts"] == tts


@pytest.mark.parametrize(
    ("room_name", "verified"), [("call-abc", True), ("pubcall-abc", True), (ROOM, False)]
)
def test_other_calls_keep_the_default(room_name, verified):
    cfg = {"tts": {"voice_id": DEFAULT_VOICE_ID}, "facetime": {"tts": {"voice_id": VOICE_ID}}}

    assert m.call_tts_cfg(cfg, room_name, verified) is cfg


@pytest.mark.parametrize(
    ("claim_args", "caller", "voice_id"),
    [
        ({}, JOEL, VOICE_ID),
        ({"secret": "wrong"}, "", DEFAULT_VOICE_ID),
        ({"ts": NOW - 121}, "", DEFAULT_VOICE_ID),
    ],
    ids=["valid", "bad-signature", "stale"],
)
def test_claim_resolution_controls_voice(monkeypatch, claim_args, caller, voice_id):
    monkeypatch.setattr(m, "_facetime_claim_secret", lambda: SECRET)
    monkeypatch.setattr(m.time, "time", lambda: NOW)
    cfg = {"tts": {"voice_id": DEFAULT_VOICE_ID}, "facetime": {"tts": {"voice_id": VOICE_ID}}}

    caller_raw = m.resolve_caller_raw(ROOM, IDENT, attrs(**claim_args), True)
    assert caller_raw == caller
    verified = ROOM.startswith(m.FACETIME_ROOM_PREFIX) and bool(caller_raw)
    assert m.call_tts_cfg(cfg, ROOM, verified)["tts"]["voice_id"] == voice_id


@pytest.mark.parametrize(
    "overrides",
    [
        {},
        {"facetime": {}},
        {"facetime": ""},
        {"facetime": []},
        {"facetime": {"tts": "bad"}},
        {"facetime": {"tts": {"voice_id": ""}}},
        {"facetime": {"tts": {"voice_id": 123}}},
    ],
)
def test_missing_or_malformed_facetime_config_keeps_the_default(overrides):
    cfg = {"tts": {"voice_id": DEFAULT_VOICE_ID}, **overrides}

    assert m.call_tts_cfg(cfg, ROOM, True) is cfg


@pytest.mark.parametrize(
    ("local_yaml", "voice_id"),
    [
        (None, VOICE_ID),
        ("tts: {stability: 0.6}\n", VOICE_ID),
        ("facetime: {tts: {voice_id: local-voice}}\n", "local-voice"),
        ("facetime: {tts: {voice_id: ''}}\n", "bIHbv24MWmeRgasZH58o"),
    ],
    ids=["shipped-default", "no-local-facetime", "local-override", "local-opt-out"],
)
def test_load_config_selects_facetime_voice(monkeypatch, tmp_path, local_yaml, voice_id):
    config_path = tmp_path / "voice-agent.yaml"
    if local_yaml is not None:
        config_path.write_text(local_yaml, encoding="utf-8")
    monkeypatch.setattr(m, "CONFIG_PATH", config_path)

    cfg = m.load_config()
    assert m.call_tts_cfg(cfg, ROOM, True)["tts"]["voice_id"] == voice_id
