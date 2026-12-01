"""Launch the localhost UI in a Chrome window protected by Invisiwind."""

import ctypes
from ctypes import wintypes
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit

log = logging.getLogger("devops-shack-voiceops")
_processes = {}
_processes_lock = threading.Lock()
_pending = {}
_pending_lock = threading.Lock()


class ProtectedBrowserError(RuntimeError):
    pass


def close_all():
    with _processes_lock:
        processes = list(_processes.items())
    for process, finished in processes:
        try:
            if process.poll() is None:
                process.terminate()
        except OSError:
            if process.poll() is None:
                log.exception("Could not close the protected Chrome process.")
        if not finished.wait(7):
            log.warning("Protected Chrome did not finish shutting down.")


def _chrome():
    candidates = [
        Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"
        for base in (os.getenv("PROGRAMFILES"), os.getenv("PROGRAMFILES(X86)"), os.getenv("LOCALAPPDATA"))
        if base
    ]
    found = shutil.which("chrome.exe")
    if found:
        candidates.insert(0, Path(found))
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise ProtectedBrowserError("Google Chrome was not found on this Windows computer.")


def _invisiwind():
    configured = os.getenv("INVISIWIND_EXE")
    if configured:
        executable = Path(configured)
    else:
        local_appdata = os.getenv("LOCALAPPDATA")
        if not local_appdata:
            raise ProtectedBrowserError("Set INVISIWIND_EXE to the Invisiwind executable.")
        executable = Path(local_appdata) / "VoiceOps" / "Invisiwind" / "v2.1.0" / "Invisiwind64.exe"
    if not executable.is_file():
        raise ProtectedBrowserError(
            "Invisiwind v2.1.0 was not found. Install it or set INVISIWIND_EXE; see the README."
        )
    return executable.resolve()


def _find_window(pid, title):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user32.IsWindowVisible.argtypes = (wintypes.HWND,)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = (callback_type, wintypes.LPARAM)
    user32.EnumWindows.restype = wintypes.BOOL
    matches = []

    @callback_type
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user32.IsWindowVisible(hwnd):
            text = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, text, len(text))
            if text.value == title:
                matches.append(hwnd)
        return True

    if not user32.EnumWindows(visit, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return matches[0] if len(matches) == 1 else None


def _is_protected(hwnd):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.IsWindow.argtypes = (wintypes.HWND,)
    user32.GetWindowDisplayAffinity.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    affinity = wintypes.DWORD()
    return bool(
        user32.IsWindow(hwnd)
        and user32.GetWindowDisplayAffinity(hwnd, ctypes.byref(affinity))
        and affinity.value == 0x11
    )


def _window_exists(hwnd):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.IsWindow.argtypes = (wintypes.HWND,)
    return bool(user32.IsWindow(hwnd))


def bootstrap(token):
    with _pending_lock:
        return _pending.get(token)


def waiting_page(title, target, token):
    return (
        "<!doctype html><title>" + title + "</title>"
        "<p id='status'>Preparing the protected VoiceOps window...</p>"
        "<script>async function check(){"
        "try { const response = await fetch(" + json.dumps(f"/api/protected-bootstrap/{token}/ready")
        + ", {cache:'no-store'});"
        "if (!response.ok) { document.getElementById('status').textContent = 'Protection request expired.'; return; }"
        "if (await response.text() === 'ready')"
        " { location.replace(" + json.dumps(target) + "); return; } }"
        "catch (e) { document.getElementById('status').textContent = 'Could not reach the local server.'; return; }"
        "setTimeout(check, 250); } check();</script>"
    )


def launch(target):
    chrome = _chrome()
    executable = _invisiwind()
    token = secrets.token_hex(24)
    title = "VoiceOps-Starting-" + token
    ready = threading.Event()
    finished = threading.Event()
    profile = tempfile.TemporaryDirectory(prefix="voiceops-chrome-")
    process = None

    def cleanup():
        try:
            if process is not None:
                process.wait()
            with _pending_lock:
                _pending.pop(token, None)
            for attempt in range(20):
                try:
                    profile.cleanup()
                    break
                except OSError:
                    if attempt == 19:
                        log.exception("Could not remove the temporary Chrome profile.")
                    else:
                        time.sleep(0.25)
        finally:
            with _processes_lock:
                _processes.pop(process, None)
            finished.set()

    def monitor(hwnd):
        try:
            while process.poll() is None:
                if not _is_protected(hwnd):
                    if _window_exists(hwnd):
                        log.error("Chrome window protection was lost; closing the dedicated window.")
                    break
                time.sleep(0.25)
        except Exception:
            log.exception("Could not monitor Chrome window protection.")
        finally:
            if process.poll() is None:
                process.terminate()
            cleanup()

    try:
        with _pending_lock:
            _pending[token] = (title, target, ready)
        parts = urlsplit(target)
        origin = f"{parts.scheme}://{parts.netloc}"
        process = subprocess.Popen([
            str(chrome), f"--user-data-dir={profile.name}", "--no-first-run",
            "--no-default-browser-check", f"--app={origin}/api/protected-bootstrap/{token}",
        ])
        with _processes_lock:
            _processes[process] = finished
        deadline = time.monotonic() + 30
        hwnd = None
        while time.monotonic() < deadline and process.poll() is None:
            hwnd = _find_window(process.pid, title)
            if hwnd is not None:
                break
            time.sleep(0.1)
        if hwnd is None:
            raise ProtectedBrowserError("The dedicated Chrome window did not start.")
        try:
            result = subprocess.run(
                [str(executable), "--hide", "--hwnd", str(hwnd), str(process.pid)],
                capture_output=True, text=True, timeout=15, check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise ProtectedBrowserError("Invisiwind timed out.") from exc
        if result.returncode:
            detail = (result.stderr or result.stdout).strip()
            raise ProtectedBrowserError(f"Invisiwind failed: {detail or result.returncode}")
        if not _is_protected(hwnd):
            raise ProtectedBrowserError("Windows did not confirm protection for the Chrome window.")
        ready.set()
        threading.Thread(target=monitor, args=(hwnd,), daemon=True).start()
    except Exception:
        if process is not None and process.poll() is None:
            process.terminate()
        cleanup()
        raise
