import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from livekit import api

from santa_observer import observe

ROOM = "facetime-1900000000"


def agent(host="voice-guest", *, sid="agent-original", mode="santa"):
    return api.ParticipantInfo(kind=api.ParticipantInfo.AGENT, identity="ignored", sid=sid,
                               state=api.ParticipantInfo.ACTIVE, attributes={
                                   "joelclaw.worker_host": host, "lk.agent.state": "speaking", "joelclaw.mode": mode,
                               })


def participants(*agents):
    return api.ListParticipantsResponse(participants=[api.ParticipantInfo(identity="bridge"), *agents])


@pytest.mark.parametrize("scenario", ["pass", "wrong_worker", "wrong_mode", "multiple_agents", "replacement", "santa_not_seen", "empty_after_end"])
def test_observer_waits_for_room_end_and_rejects_another_agent(scenario, monkeypatch):
    original_sleep = asyncio.sleep

    async def fast_sleep(_delay):
        await original_sleep(0)

    monkeypatch.setattr("santa_observer.asyncio.sleep", fast_sleep)
    missing = api.TwirpError("not_found", "fixture room not found", status=404)
    listings = {
        "pass": [missing, participants(agent()), participants(), missing],
        "wrong_worker": [participants(agent("wrong-worker"))],
        "wrong_mode": [participants(agent(mode="normal"))],
        "multiple_agents": [participants(agent()), participants(agent(), agent(sid="other"))],
        "replacement": [participants(agent()), participants(), participants(agent(sid="other"))],
        "santa_not_seen": [participants(agent(mode="")), missing],
        "empty_after_end": [participants(agent()), api.ListParticipantsResponse()],
    }[scenario]
    room = SimpleNamespace(list_participants=AsyncMock(side_effect=listings),
                           list_rooms=AsyncMock(return_value=api.ListRoomsResponse()))
    report = asyncio.run(observe(room, ROOM, "voice-guest", 0.2))
    assert report["result"] == {"replacement": "multiple_agents", "empty_after_end": "pass"}.get(scenario, scenario)
    if report["result"] == "pass":
        assert report == {"result": "pass", "worker_host": "voice-guest", "agent_state": "speaking",
                          "participant_state": "ACTIVE", "mode": "santa"}
    assert room.list_participants.await_count == len(listings)
    assert all(call.args == (api.ListParticipantsRequest(room=ROOM),) for call in room.list_participants.await_args_list)
    assert room.list_rooms.await_count == int(scenario == "empty_after_end")


def test_observer_does_not_pass_while_room_is_open():
    service = SimpleNamespace(list_participants=AsyncMock(return_value=participants(agent())))
    assert asyncio.run(observe(service, ROOM, "voice-guest", 0.01))["result"] == "timeout"


def test_reserved_room_names_are_not_synthetic_bridge_observations():
    service = AsyncMock()
    assert asyncio.run(observe(service, "facetime-smoke-1900000000", "voice-guest", 1))["result"] == "invalid_room"
    service.list_participants.assert_not_awaited()
