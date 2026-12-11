"""The call tracker must never freeze the agent process when Convex is down.

2026-12-11: every answered call on Flagg went silent. Right after session.start the
worker called call_tracker, whose native Convex client blocks while holding the GIL.
With the local backend unreachable, the event loop, LiveKit's FFI callbacks and the
job's IPC pong all stopped, and LiveKit killed the job as unresponsive.

Each probe runs in a child process because a frozen GIL would hang pytest itself.
"""

import socket
import subprocess
import sys
import textwrap
from pathlib import Path

VOICE_DIR = Path(__file__).resolve().parents[1]

PROBE = textwrap.dedent(
    """
    import asyncio, os, sys, time
    sys.path.insert(0, sys.argv[1])
    os.environ["CONVEX_URL"] = sys.argv[2]
    import call_tracker
    call_tracker._HEARTBEAT_S = 0.2  # hit the backend often while we watch the loop

    async def main():
        worst = 0.0
        call_tracker.track_session_start("probe-room", "probe", "probe-caller")
        heartbeat = call_tracker.start_heartbeat("probe-room")
        last = time.monotonic()
        end = last + 4.0
        while time.monotonic() < end:
            await asyncio.sleep(0.02)
            now = time.monotonic()
            worst = max(worst, now - last - 0.02)
            last = now
        heartbeat.cancel()
        print(f"WORST_LAG={worst:.3f}", flush=True)

    asyncio.run(main())
    os._exit(0)
    """
)


def _closed_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _run_probe(url: str) -> float:
    try:
        result = subprocess.run(
            [sys.executable, "-c", PROBE, str(VOICE_DIR), url],
            capture_output=True, text=True, timeout=20,
        )
    except subprocess.TimeoutExpired:
        raise AssertionError("agent process froze: the event loop never got back control") from None
    lines = [line for line in result.stdout.splitlines() if line.startswith("WORST_LAG=")]
    assert lines, f"probe printed no result (exit {result.returncode}): {result.stderr[-2000:]}"
    return float(lines[0].split("=", 1)[1])


def test_unreachable_backend_never_stalls_the_event_loop() -> None:
    worst = _run_probe(f"http://127.0.0.1:{_closed_port()}")
    assert worst < 0.25, f"event loop stalled {worst:.2f}s with Convex refusing connections"


def test_backend_that_never_answers_never_stalls_the_event_loop() -> None:
    # Accepts the TCP connection (kernel backlog) but never replies: the slow-backend case.
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(64)
        worst = _run_probe(f"http://127.0.0.1:{server.getsockname()[1]}")
    assert worst < 0.25, f"event loop stalled {worst:.2f}s with Convex not answering"
