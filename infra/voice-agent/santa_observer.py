"""Read a synthetic FaceTime room's agent state via the server API; never join it."""

import argparse
import asyncio
import json
import math

from livekit import api
from livekit.agents.types import ATTRIBUTE_AGENT_STATE

from santa_window import bridge_room

WORKER_HOST_ATTRIBUTE = "joelclaw.worker_host"


async def observe(room_service, room: str, expected_host: str, timeout: float) -> dict:
    result = {"result": "timeout", "worker_host": None, "agent_state": None, "participant_state": None}
    if not bridge_room(room):
        return {**result, "result": "invalid_room"}
    try:
        async with asyncio.timeout(timeout):
            while True:
                try:
                    listing = await room_service.list_participants(api.ListParticipantsRequest(room=room))
                except api.TwirpError as exc:
                    if exc.code != "not_found":
                        return {**result, "result": "list_failed"}
                else:
                    agents = [p for p in listing.participants if p.kind == api.ParticipantInfo.AGENT]
                    if len(agents) > 1:
                        return {**result, "result": "multiple_agents"}
                    if agents:
                        worker = agents[0]
                        host = worker.attributes.get(WORKER_HOST_ATTRIBUTE)
                        state = worker.attributes.get(ATTRIBUTE_AGENT_STATE)
                        result.update(worker_host=host, agent_state=state,
                                      participant_state=api.ParticipantInfo.State.Name(worker.state))
                        if host and host != expected_host:
                            return {**result, "result": "wrong_worker"}
                        if host and state and worker.state == api.ParticipantInfo.ACTIVE:
                            return {**result, "result": "pass"}
                await asyncio.sleep(0.25)
    except TimeoutError:
        return result


async def run(args) -> dict:
    async with api.LiveKitAPI() as livekit:
        return await observe(livekit.room, args.room, args.worker_host, args.timeout)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("room")
    parser.add_argument("--worker-host", required=True)
    parser.add_argument("--timeout", type=float, default=20.0)
    args = parser.parse_args()
    if not bridge_room(args.room) or not math.isfinite(args.timeout) or not 0 < args.timeout <= 60:
        parser.error("use a synthetic bridge room and a timeout between 0 and 60 seconds")
    try:
        result = asyncio.run(run(args))
    except Exception:
        result = {"result": "observer_error"}
    print(json.dumps(result))
    raise SystemExit(0 if result["result"] == "pass" else 1)


if __name__ == "__main__":
    main()
