import ctypes
import sys
import types
import unittest
from unittest.mock import patch

from app import desktop


class Event:
    def __init__(self):
        self.handlers = []

    def __iadd__(self, handler):
        self.handlers.append(handler)
        return self

    def wait(self, _timeout):
        return True


class DesktopTests(unittest.TestCase):
    def run_launcher(self, protection, recreate=False):
        calls = []
        handle = types.SimpleNamespace(ToInt64=lambda: 42)
        native = types.SimpleNamespace(
            Handle=handle,
            HandleCreated=Event(),
            Hide=lambda: calls.append("hide"),
            Close=lambda: calls.append("close"),
        )
        events = types.SimpleNamespace(before_show=Event(), shown=Event())
        window = types.SimpleNamespace(
            native=native,
            events=events,
            show=lambda: calls.append("show"),
            destroy=lambda: calls.append("destroy"),
        )

        def create_window(*_args, **kwargs):
            self.assertTrue(kwargs["hidden"])
            return window

        def start(callback, gui):
            self.assertEqual(gui, "edgechromium")
            for handler in events.before_show.handlers:
                handler()
            callback()
            if recreate:
                for handler in native.HandleCreated.handlers:
                    handler(native, None)

        webview = types.SimpleNamespace(create_window=create_window, start=start)
        with patch.object(desktop, "check_server"), \
             patch.object(desktop, "protect_window", side_effect=protection), \
             patch.dict(sys.modules, {"webview": webview}), \
             patch.object(sys, "platform", "win32"), \
             patch.object(sys, "getwindowsversion", return_value=types.SimpleNamespace(build=19041), create=True):
            try:
                desktop.main()
            except RuntimeError as exc:
                calls.append(str(exc))
        return calls

    def test_window_is_shown_only_after_protection_succeeds(self):
        calls = self.run_launcher(lambda hwnd: self.assertEqual(hwnd, 42))
        self.assertEqual(calls, ["show"])

    def test_window_stays_hidden_if_protection_fails(self):
        calls = self.run_launcher(OSError("access denied"))
        self.assertEqual(calls[0], "destroy")
        self.assertIn("access denied", calls[1])

    def test_unexpected_protection_error_also_fails_closed(self):
        calls = self.run_launcher(AttributeError("missing handle"))
        self.assertEqual(calls[0], "destroy")
        self.assertIn("missing handle", calls[1])

    def test_recreated_handle_is_protected_again(self):
        handles = []
        calls = self.run_launcher(handles.append, recreate=True)
        self.assertEqual(calls, ["show"])
        self.assertEqual(handles, [42, 42])

    def test_recreated_handle_is_closed_if_protection_fails(self):
        calls = self.run_launcher([None, OSError("protection lost")], recreate=True)
        self.assertEqual(calls[:3], ["show", "hide", "close"])
        self.assertIn("protection lost", calls[3])

    def test_windows_affinity_is_verified(self):
        class Function:
            def __init__(self, result):
                self.result = result

            def __call__(self, *_args):
                return self.result

        user32 = types.SimpleNamespace(
            SetWindowDisplayAffinity=Function(True),
            GetWindowDisplayAffinity=Function(True),
        )
        with patch.object(ctypes, "WinDLL", return_value=user32, create=True):
            with self.assertRaisesRegex(RuntimeError, "did not enable"):
                desktop.protect_window(42)


if __name__ == "__main__":
    unittest.main()
