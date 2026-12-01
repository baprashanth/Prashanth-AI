"""Windows desktop window with best-effort screen-capture exclusion."""

import ctypes
import json
import sys
from ctypes import wintypes
from urllib.error import URLError
from urllib.request import urlopen

URL = "http://127.0.0.1:8000"
WDA_EXCLUDEFROMCAPTURE = 0x11


def check_server():
    try:
        with urlopen(f"{URL}/api/health", timeout=3) as response:
            health = json.load(response)
    except (OSError, URLError, ValueError) as exc:
        raise RuntimeError(
            "Cannot reach the VoiceOps server at 127.0.0.1:8000. "
            "Start it with run-local.ps1 first."
        ) from exc
    if not isinstance(health, dict) or health.get("application") != "DevOps Shack VoiceOps Assistant":
        raise RuntimeError("The service on port 8000 is not the VoiceOps server.")


def protect_window(hwnd):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    set_affinity = user32.SetWindowDisplayAffinity
    set_affinity.argtypes = (wintypes.HWND, wintypes.DWORD)
    set_affinity.restype = wintypes.BOOL
    get_affinity = user32.GetWindowDisplayAffinity
    get_affinity.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    get_affinity.restype = wintypes.BOOL

    if not set_affinity(hwnd, WDA_EXCLUDEFROMCAPTURE):
        raise ctypes.WinError(ctypes.get_last_error())
    affinity = wintypes.DWORD()
    if not get_affinity(hwnd, ctypes.byref(affinity)):
        raise ctypes.WinError(ctypes.get_last_error())
    if affinity.value != WDA_EXCLUDEFROMCAPTURE:
        raise RuntimeError("Windows did not enable capture exclusion for the window.")


def main():
    if sys.platform != "win32" or sys.getwindowsversion().build < 19041:
        raise RuntimeError("Protected desktop mode requires Windows 10 version 2004 or newer.")

    check_server()
    try:
        import webview
    except ImportError as exc:
        raise RuntimeError(
            "Desktop dependencies are missing. Install requirements-desktop.txt."
        ) from exc

    window = webview.create_window(
        "VoiceOps - capture-protected window",
        f"{URL}/?desktop=1",
        width=1100,
        height=800,
        min_size=(600, 500),
        hidden=True,
        text_select=True,
    )
    failure = []
    protected = False

    def before_show():
        nonlocal protected
        try:
            protect_window(window.native.Handle.ToInt64())
            protected = True
            window.native.HandleCreated += handle_created
        except Exception as exc:
            failure.append(str(exc))

    def handle_created(sender, _event):
        nonlocal protected
        protected = False
        try:
            protect_window(sender.Handle.ToInt64())
            protected = True
        except Exception as exc:
            failure.append(str(exc))
            sender.Hide()
            sender.Close()

    def show_if_protected():
        if not window.events.shown.wait(30):
            failure.append("The desktop window did not start.")
            return
        if not protected or failure:
            if not failure:
                failure.append("Capture protection was not initialized.")
            window.destroy()
        else:
            window.show()

    window.events.before_show += before_show
    webview.start(show_if_protected, gui="edgechromium")
    if failure:
        raise RuntimeError(f"Capture protection could not be enabled: {failure[0]}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError) as exc:
        print(f"Desktop startup failed: {exc}", file=sys.stderr)
        sys.exit(1)
