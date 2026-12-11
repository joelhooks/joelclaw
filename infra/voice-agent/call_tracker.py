"""Non-blocking Convex live-call telemetry.

Environment:
  CONVEX_URL: self-hosted Convex deployment URL (module disables itself if absent).
  CONVEX_ADMIN_KEY: optional self-hosted deploy/admin key sent as admin auth.
  Never required on the call-answering path.

Every public write only submits background work to a small thread pool; the event
loop never waits on Convex. Each write is one stdlib HTTP POST to /api/mutation
with a hard socket timeout. Failures are dropped and logged once per room. Three
consecutive failures open a 30-second circuit before one recovery probe is allowed.

Never use the native `convex.ConvexClient` here. Its mutation() blocks while holding
the GIL, so an unreachable backend froze the whole agent process: no audio, no
LiveKit events, no IPC pong, and LiveKit killed every answered call as unresponsive
(2026-12-11, tests/test_call_tracker_freeze.py). urllib releases the GIL on I/O.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

logger = logging.getLogger("joelclaw-voice.call-tracker")

_TIMEOUT_S = 1.0
_HEARTBEAT_S = 5.0
_FAILURE_LIMIT = 3
_RECOVERY_PROBE_S = 30.0
_WARNED_ROOMS_MAX = 256
_dispatch_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="call-tracker-dispatch")
_lock = threading.Lock()
_failures = 0
_disabled_until = 0.0
_warned_rooms: set[str] = set()


class _HttpMutationClient:
    """Convex's public HTTP function API, stdlib only, with a hard timeout."""

    def __init__(self, url: str, admin_key: str = "") -> None:
        self.endpoint = url.rstrip("/") + "/api/mutation"
        self.headers = {"Content-Type": "application/json"}
        if admin_key:
            self.headers["Authorization"] = f"Convex {admin_key}"

    def mutation(self, name: str, args: dict[str, Any]) -> Any:
        body = json.dumps({"path": name, "args": args, "format": "json"}).encode()
        request = urllib.request.Request(self.endpoint, data=body, headers=self.headers, method="POST")
        with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as response:
            payload = json.loads(response.read() or b"{}")
        if payload.get("status") != "success":
            raise RuntimeError(f"convex mutation {name} returned status {payload.get('status')!r}")
        return payload.get("value")


_client: _HttpMutationClient | None = None
_client_url = ""


def _get_client() -> _HttpMutationClient | None:
    global _client, _client_url
    url = os.environ.get("CONVEX_URL", "").strip()
    if not url:
        return None
    if _client is None or _client_url != url:
        _client = _HttpMutationClient(url, os.environ.get("CONVEX_ADMIN_KEY", "").strip())
        _client_url = url
    return _client


def _warn_once(room: str, name: str, error: BaseException) -> None:
    with _lock:
        if room in _warned_rooms:
            return
        if len(_warned_rooms) >= _WARNED_ROOMS_MAX:
            _warned_rooms.clear()
        _warned_rooms.add(room)
    # The error type only: messages can carry URLs or server text.
    logger.warning("call tracking unavailable for room %s (%s on %s); the call continues",
                   room or "-", type(error).__name__, name)


def _call_mutation(name: str, args: dict[str, Any]) -> None:
    global _failures, _disabled_until
    with _lock:
        if time.monotonic() < _disabled_until:
            return
    try:
        client = _get_client()
        if client is None:
            return
        client.mutation(name, args)
    except Exception as error:
        with _lock:
            _failures += 1
            if _failures >= _FAILURE_LIMIT:
                _disabled_until = time.monotonic() + _RECOVERY_PROBE_S
        _warn_once(str(args.get("room", "")), name, error)
        return
    with _lock:
        _failures = 0
        _disabled_until = 0.0


def _fire(name: str, args: dict[str, Any]) -> None:
    try:
        _dispatch_executor.submit(_call_mutation, name, args)
    except RuntimeError:
        pass  # executor shut down at interpreter exit: telemetry is optional


def _caller_hash(caller: str) -> str:
    return hashlib.sha256(caller.strip().encode("utf-8")).hexdigest()[:12] if caller.strip() else "anonymous"


def track_session_start(room: str, tier: str, caller: str) -> None:
    _fire("callTelemetry:upsertSessionStart", {
        "room": room, "tier": tier, "callerHash": _caller_hash(caller), "startedAt": int(time.time() * 1000)
    })


def track_turn(room: str, **metrics: Any) -> None:
    allowed = {"idx", "eouDelayMs", "llmTtftMs", "ttsTtfbMs", "toolCalls", "transcriptLine", "ts"}
    payload = {key: value for key, value in metrics.items() if key in allowed and value is not None}
    payload["room"] = room
    payload.setdefault("ts", int(time.time() * 1000))
    _fire("callTelemetry:addTurn", payload)


def track_session_end(room: str, reason: str) -> None:
    _fire("callTelemetry:endSession", {"room": room, "reason": reason, "endedAt": int(time.time() * 1000)})


def _heartbeat(room: str) -> None:
    _fire("callTelemetry:heartbeat", {"room": room, "ts": int(time.time() * 1000)})


async def _heartbeat_loop(room: str) -> None:
    while True:
        _heartbeat(room)
        await asyncio.sleep(_HEARTBEAT_S)


def start_heartbeat(room: str) -> asyncio.Task[None]:
    return asyncio.create_task(_heartbeat_loop(room), name=f"convex-heartbeat:{room}")
