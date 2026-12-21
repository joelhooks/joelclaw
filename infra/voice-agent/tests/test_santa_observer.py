import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from livekit import api

from santa_observer import observe

ROOM = "facetime-1900000000"


def agent(host, state):
    return api.ParticipantInfo(kind=api.ParticipantInfo.AGENT, identity="ignored",
                               state=api.ParticipantInfo.ACTIVE,
                               attributes={"joelclaw.worker_host": host, "lk.agent.state": state})


@pytest.mark.parametrize(("hosts", "result"), [
    (["voice-guest"], "pass"), (["wrong-worker"], "wrong_worker"),
    (["voice-guest", "other"], "multiple_agents"), ([], "timeout"),
])
def test_observer_reads_only_server_participants(hosts, result):
    response = api.ListParticipantsResponse(participants=[api.ParticipantInfo(identity="bridge"),
                                                         *(agent(h, "speaking") for h in hosts)])
    room = SimpleNamespace(list_participants=AsyncMock(return_value=response))
    report = asyncio.run(observe(room, ROOM, "voice-guest", 0.1))
    assert report["result"] == result
    if result == "pass":
        assert report == {"result": "pass", "worker_host": "voice-guest", "agent_state": "speaking",
                          "participant_state": "ACTIVE"}
    room.list_participants.assert_awaited_once_with(api.ListParticipantsRequest(room=ROOM))


def test_reserved_room_names_are_not_synthetic_bridge_observations():
    service = AsyncMock()
    assert asyncio.run(observe(service, "facetime-smoke-1900000000", "voice-guest", 1))["result"] == "invalid_room"
    service.list_participants.assert_not_awaited()
