import array
import math
import time

import pytest

import canary_guest_call as canary
import main


def _tone(amplitude: int, samples: int = 160) -> bytes:
    return array.array("h", [int(amplitude * math.sin(i / 3)) for i in range(samples)]).tobytes()


def test_request_only_dials_our_own_number_into_a_guest_room() -> None:
    req = canary.build_request("+13605550100", canary.ROOM_PREFIX + "1")
    assert req["sip_call_to"] == "+13605550100"
    assert req["sip_trunk_id"] == main.OUTBOUND_TRUNK_ID
    assert req["room_name"].startswith(main.GUEST_OUTBOUND_ROOM_PREFIX)
    assert req["max_call_duration_s"] <= 120
    with pytest.raises(ValueError):
        canary.build_request("13605550100", canary.ROOM_PREFIX + "1")
    with pytest.raises(ValueError):
        canary.build_request("+13605550100", "call-outbound-joel-1")


def test_canary_attributes_pass_the_agents_guest_checks() -> None:
    spec = main.guest_call_spec(canary.CANARY_SPEC)
    assert spec is not None, "guest-topics/canary.md must exist and the attributes must validate"
    # Person or recording, the agent has approved words to say, so a healthy agent always speaks.
    for category in ("human", "uncertain", "machine-vm"):
        action, text = main.guest_greeting_plan(category, spec)
        assert action in ("opener", "voicemail") and text


def test_silence_is_not_speech_and_sustained_voice_is() -> None:
    meter = canary.SpeechMeter()
    now = time.monotonic()
    for _ in range(100):
        assert not meter.add(canary.frame_rms(_tone(0)), 0.01, now)
    for _ in range(100):
        meter.add(canary.frame_rms(_tone(40)), 0.01, now)  # line noise
    assert not meter.spoke
    for _ in range(29):
        meter.add(canary.frame_rms(_tone(4000)), 0.01, now)
    assert not meter.spoke
    meter.add(canary.frame_rms(_tone(4000)), 0.02, now)
    assert meter.spoke and meter.first_voiced_at == now


def test_verdict_fails_closed_when_nothing_was_heard() -> None:
    obs = canary.Observation(room="r", started_at=time.monotonic())
    verdict = obs.verdict()
    assert verdict["result"] == "fail" and verdict["agent_spoke"] is False


def test_worker_host_is_a_short_name() -> None:
    assert main.worker_host() and "." not in main.worker_host()
