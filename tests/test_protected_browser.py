import asyncio
import json
import threading
import types
import unittest
from unittest.mock import Mock, patch

from starlette.requests import Request

from app import protected_browser, server


def request(origin, client="127.0.0.1"):
    return Request({
        "type": "http",
        "method": "POST",
        "scheme": "http",
        "server": ("localhost", 8000),
        "client": (client, 12345),
        "path": "/api/protected-browser",
        "query_string": b"",
        "headers": [(b"host", b"localhost:8000"), (b"origin", origin.encode())],
    })


class ProtectedBrowserTests(unittest.TestCase):
    def test_waiting_page_is_released_only_after_protection(self):
        ready = threading.Event()
        with protected_browser._pending_lock:
            protected_browser._pending["test-token"] = ("test", "http://localhost:8000/", ready)
        try:
            response = server.protected_bootstrap_ready("test-token")
            self.assertEqual(response.body, b"waiting")
            ready.set()
            response = server.protected_bootstrap_ready("test-token")
            self.assertEqual(response.body, b"ready")
        finally:
            with protected_browser._pending_lock:
                protected_browser._pending.pop("test-token")

    def test_remote_and_cross_origin_requests_are_rejected(self):
        with patch.object(server.protected_browser, "launch") as launch:
            for req in (
                request("http://localhost:8000", client="192.0.2.1"),
                request("https://example.invalid"),
                request("http://["),
            ):
                response = asyncio.run(server.open_protected_browser(req))
                self.assertEqual(response.status_code, 403)
            launch.assert_not_called()

    def test_local_request_opens_the_same_localhost_origin(self):
        with patch.object(server.sys, "platform", "win32"), \
             patch.object(server.protected_browser, "launch") as launch:
            response = asyncio.run(server.open_protected_browser(request("http://localhost:8000")))
        self.assertEqual(response, {"ok": True})
        launch.assert_called_once_with("http://localhost:8000/?protected=1")

    def test_launch_failure_is_reported(self):
        with patch.object(server.sys, "platform", "win32"), \
             patch.object(server.protected_browser, "launch", side_effect=protected_browser.ProtectedBrowserError("not installed")):
            response = asyncio.run(server.open_protected_browser(request("http://localhost:8000")))
        self.assertEqual(response.status_code, 500)
        self.assertEqual(json.loads(response.body)["error"], "not installed")

    def test_invisiwind_targets_only_the_dedicated_process_and_window(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        ready = Mock()
        profile = types.SimpleNamespace(name="profile", cleanup=lambda: None)
        result = types.SimpleNamespace(returncode=0, stdout="", stderr="")
        with patch.object(protected_browser, "_chrome", return_value="chrome.exe"), \
             patch.object(protected_browser, "_invisiwind", return_value="Invisiwind64.exe"), \
             patch.object(protected_browser.secrets, "token_hex", return_value="test-token"), \
             patch.object(protected_browser.threading, "Event", return_value=ready), \
             patch.object(protected_browser.tempfile, "TemporaryDirectory", return_value=profile), \
             patch.object(protected_browser.subprocess, "Popen", return_value=process), \
             patch.object(protected_browser.subprocess, "run", return_value=result) as run, \
             patch.object(protected_browser, "_find_window", return_value=42), \
             patch.object(protected_browser, "_is_protected", return_value=True), \
             patch.object(protected_browser.threading, "Thread"):
            protected_browser.launch("http://localhost:8000/?protected=1")
        run.assert_called_once_with(
            ["Invisiwind64.exe", "--hide", "--hwnd", "42", "123"],
            capture_output=True, text=True, timeout=15, check=False,
        )
        ready.set.assert_called_once()
        with protected_browser._processes_lock:
            protected_browser._processes.pop(process)
        with protected_browser._pending_lock:
            protected_browser._pending.pop("test-token")

    def test_invisiwind_failure_never_releases_the_waiting_page(self):
        process = Mock(pid=123)
        process.poll.return_value = None
        ready, finished = Mock(), Mock()
        profile = types.SimpleNamespace(name="profile", cleanup=Mock(side_effect=[PermissionError(), None]))
        result = types.SimpleNamespace(returncode=1, stdout="", stderr="denied")
        with patch.object(protected_browser, "_chrome", return_value="chrome.exe"), \
             patch.object(protected_browser, "_invisiwind", return_value="Invisiwind64.exe"), \
             patch.object(protected_browser.secrets, "token_hex", return_value="test-token"), \
             patch.object(protected_browser.threading, "Event", side_effect=[ready, finished]), \
             patch.object(protected_browser.tempfile, "TemporaryDirectory", return_value=profile), \
             patch.object(protected_browser.subprocess, "Popen", return_value=process), \
             patch.object(protected_browser.subprocess, "run", return_value=result), \
             patch.object(protected_browser, "_find_window", return_value=42), \
             patch.object(protected_browser.time, "sleep"):
            with self.assertRaisesRegex(protected_browser.ProtectedBrowserError, "denied"):
                protected_browser.launch("http://localhost:8000/?protected=1")
        ready.set.assert_not_called()
        process.terminate.assert_called_once()
        self.assertEqual(profile.cleanup.call_count, 2)
        self.assertIsNone(protected_browser.bootstrap("test-token"))


if __name__ == "__main__":
    unittest.main()
