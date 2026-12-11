import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch

import call_tracker


class CallTrackerTest(unittest.TestCase):
    def setUp(self) -> None:
        call_tracker._failures = 0
        call_tracker._disabled_until = 0.0
        call_tracker._warned_rooms.clear()

    def test_hashes_caller_and_returns_without_waiting(self) -> None:
        client = Mock()
        with patch.object(call_tracker, "_get_client", return_value=client):
            started = time.monotonic()
            call_tracker.track_session_start("pubcall-1", "public", "+13605551212")
            self.assertLess(time.monotonic() - started, 0.05)
            deadline = time.monotonic() + 1
            while not client.mutation.called and time.monotonic() < deadline:
                time.sleep(0.01)
        self.assertEqual(client.mutation.call_args.args[0], "callTelemetry:upsertSessionStart")
        args = client.mutation.call_args.args[1]
        self.assertNotEqual(args["callerHash"], "+13605551212")
        self.assertEqual(len(args["callerHash"]), 12)

    def test_turn_end_and_heartbeat_use_call_telemetry_module(self) -> None:
        client = Mock()
        with patch.object(call_tracker, "_get_client", return_value=client):
            call_tracker.track_turn("pubcall-1", idx=0)
            call_tracker.track_session_end("pubcall-1", "completed")
            call_tracker._heartbeat("pubcall-1")
            deadline = time.monotonic() + 1
            while client.mutation.call_count < 3 and time.monotonic() < deadline:
                time.sleep(0.01)
        names = {call.args[0] for call in client.mutation.call_args_list}
        self.assertEqual(
            names,
            {
                "callTelemetry:addTurn",
                "callTelemetry:endSession",
                "callTelemetry:heartbeat",
            },
        )

    def test_three_failures_open_circuit(self) -> None:
        client = Mock()
        client.mutation.side_effect = RuntimeError("down")
        with patch.object(call_tracker, "_get_client", return_value=client):
            for _ in range(3):
                call_tracker._call_mutation("callTelemetry:heartbeat", {"room": "r"})
            call_tracker._call_mutation("callTelemetry:heartbeat", {"room": "r"})
        self.assertEqual(client.mutation.call_count, 3)
        self.assertGreater(call_tracker._disabled_until, time.monotonic())

    def test_failures_log_once_per_room(self) -> None:
        client = Mock()
        client.mutation.side_effect = OSError("refused")
        with patch.object(call_tracker, "_get_client", return_value=client), \
                patch.object(call_tracker, "_FAILURE_LIMIT", 100), \
                self.assertLogs("joelclaw-voice.call-tracker", level="WARNING") as logs:
            for _ in range(5):
                call_tracker._call_mutation("callTelemetry:heartbeat", {"room": "room-a"})
            call_tracker._call_mutation("callTelemetry:heartbeat", {"room": "room-b"})
        self.assertEqual(len(logs.records), 2)
        self.assertNotIn("refused", "".join(logs.output))

    def test_http_client_posts_convex_mutation_with_admin_auth(self) -> None:
        seen: dict = {}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                seen["path"] = self.path
                seen["auth"] = self.headers.get("Authorization")
                seen["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                reply = json.dumps({"status": "success", "value": None}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *args) -> None:
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        try:
            client = call_tracker._HttpMutationClient(f"http://127.0.0.1:{server.server_port}/", "k")
            client.mutation("callTelemetry:heartbeat", {"room": "r", "ts": 1})
        finally:
            server.server_close()
        self.assertEqual(seen["path"], "/api/mutation")
        self.assertEqual(seen["auth"], "Convex k")
        self.assertEqual(seen["body"], {"path": "callTelemetry:heartbeat", "args": {"room": "r", "ts": 1}, "format": "json"})

    def test_http_client_raises_on_convex_error(self) -> None:
        client = call_tracker._HttpMutationClient("http://unused")
        response = Mock()
        response.read.return_value = b'{"status": "error", "errorMessage": "nope"}'
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        with patch("urllib.request.urlopen", return_value=response):
            with self.assertRaises(RuntimeError):
                client.mutation("callTelemetry:heartbeat", {"room": "r"})


if __name__ == "__main__":
    unittest.main()
