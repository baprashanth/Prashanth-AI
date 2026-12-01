"""FastAPI backend for DevOps Shack VoiceOps Assistant.

Spoken questions are turned into text by the speech-to-text service set in
.env (POST /api/transcribe) or, without one, by the browser itself. Each
question then arrives over the WebSocket and the answer is streamed back from the provider picked in the UI: Groq or
Gemini. Credentials, URLs and model names come from .env.
"""

import asyncio
from contextlib import asynccontextmanager
import json
import ipaddress
import logging
import os
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles

from app import llm, stt
from app import protected_browser
from app.persona import DEVOPS_SHACK_INSTRUCTION, MEETING_LISTEN_INSTRUCTION, SILENT_MARKER

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
log = logging.getLogger("devops-shack-voiceops")

# Past question/answer pairs sent with each new question.
try:
    HISTORY_TURNS = max(0, int(os.getenv("HISTORY_TURNS") or 6))
except ValueError:
    HISTORY_TURNS = 6

# How much of each past answer is kept as context. Answers are long, and
# sending them back whole with every question would use up a provider's
# tokens-per-minute allowance within a few questions.
try:
    HISTORY_ANSWER_CHARS = max(0, int(os.getenv("HISTORY_ANSWER_CHARS") or 600))
except ValueError:
    HISTORY_ANSWER_CHARS = 600

@asynccontextmanager
async def lifespan(_app):
    yield
    await asyncio.to_thread(protected_browser.close_all)


app = FastAPI(title="DevOps Shack VoiceOps Assistant", version="2.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "application": "DevOps Shack VoiceOps Assistant",
        "providers": llm.provider_status(),
        "speech": stt.status(),
    }


@app.post("/api/protected-browser")
async def open_protected_browser(request: Request):
    origin = request.headers.get("origin", "")
    try:
        parsed = urlsplit(origin)
        local_client = request.client is not None and ipaddress.ip_address(request.client.host).is_loopback
    except ValueError:
        return JSONResponse({"error": "Open this feature from localhost on the server computer."}, status_code=403)
    if (
        not local_client
        or origin != str(request.base_url).rstrip("/")
        or parsed.scheme != "http"
        or parsed.hostname not in ("localhost", "127.0.0.1", "::1")
    ):
        return JSONResponse({"error": "Open this feature from localhost on the server computer."}, status_code=403)
    if sys.platform != "win32":
        return JSONResponse({"error": "Protected Chrome mode requires Windows."}, status_code=400)
    try:
        await asyncio.to_thread(protected_browser.launch, f"{origin}/?protected=1")
    except (OSError, protected_browser.ProtectedBrowserError) as exc:
        log.error("Protected Chrome startup failed: %s", exc)
        return JSONResponse({"error": str(exc)}, status_code=500)
    return {"ok": True}


@app.get("/api/protected-bootstrap/{token}")
def protected_bootstrap(token: str):
    pending = protected_browser.bootstrap(token)
    if pending is None:
        return PlainTextResponse("Protected window request not found.", status_code=404)
    title, target, _ready = pending
    return HTMLResponse(
        protected_browser.waiting_page(title, target, token),
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/protected-bootstrap/{token}/ready")
def protected_bootstrap_ready(token: str):
    pending = protected_browser.bootstrap(token)
    if pending is None:
        return PlainTextResponse("Protected window request not found.", status_code=404)
    return PlainTextResponse(
        "ready" if pending[2].is_set() else "waiting",
        headers={"Cache-Control": "no-store"},
    )


# When each connection was last warmed, so a burst of speech does not turn
# into a burst of requests.
_last_warm: dict[str, float] = {}
WARM_EVERY_SECONDS = 20.0


_background: set[asyncio.Task] = set()


def _in_background(work) -> None:
    # The set keeps the task alive until it is done.
    task = asyncio.create_task(work)
    _background.add(task)
    task.add_done_callback(_background.discard)


def _due(target: str) -> bool:
    now = time.monotonic()
    if now - _last_warm.get(target, -WARM_EVERY_SECONDS) < WARM_EVERY_SECONDS:
        return False
    _last_warm[target] = now
    return True


@app.post("/api/warm")
async def warm(request: Request):
    """Open the connections to the AI services while a question is being spoken."""
    try:
        provider = (await request.json()).get("provider")
    except Exception:
        provider = None
    if provider not in llm.PROVIDER_LABELS:
        provider = llm.DEFAULT_PROVIDER

    if _due("speech"):
        _in_background(stt.warm())
    if _due(provider):
        _in_background(llm.warm(provider))
    return {"ok": True}


@app.post("/api/transcribe")
async def transcribe(request: Request):
    """Turn one spoken question (a WAV clip in the request body) into text."""
    audio = await request.body()
    if not audio:
        return JSONResponse({"error": "No audio was received."}, status_code=400)
    if len(audio) > stt.MAX_CLIP_BYTES:
        return JSONResponse({"error": "The recording is too long."}, status_code=413)

    started = time.perf_counter()
    try:
        text = await stt.transcribe(audio)
    except stt.SpeechError as exc:
        log.warning("Speech-to-text failed: %s", exc)
        return JSONResponse({"error": str(exc), "permanent": exc.permanent}, status_code=502)
    except Exception as exc:
        log.exception("Speech-to-text failed")
        return JSONResponse({"error": f"{type(exc).__name__}: {exc}"}, status_code=502)

    log.info(
        "Speech-to-text: %d KB in %.2fs, %d characters",
        len(audio) // 1024, time.perf_counter() - started, len(text),
    )
    return {"text": text}


class AnswerStream:
    """Relays answer text to the browser.

    In meeting mode the model answers small talk with SILENT_MARKER. The first
    characters are held back until it is clear whether that is what is coming,
    so the marker never shows up on screen.
    """

    def __init__(self, emit, watch_marker: bool):
        self._emit = emit
        self._held = ""
        self._open = not watch_marker
        self._parts: list[str] = []
        self.silent = False

    @property
    def text(self) -> str:
        return "".join(self._parts).strip()

    async def feed(self, delta: str) -> None:
        if self.silent:
            return
        if self._open:
            self._parts.append(delta)
            await self._emit(delta)
            return
        self._held += delta
        probe = self._held.strip()
        if probe.startswith(SILENT_MARKER):
            self.silent = True
            self._held = ""
        elif not SILENT_MARKER.startswith(probe):
            await self._release()

    async def finish(self) -> None:
        if not self._open and not self.silent:
            if self._held.strip():
                await self._release()
            else:
                self.silent = True

    async def _release(self) -> None:
        self._open = True
        text, self._held = self._held, ""
        self._parts.append(text)
        await self._emit(text)


@app.websocket("/ws")
async def voice_socket(websocket: WebSocket):
    await websocket.accept()
    log.info("Browser connected")

    history: list[dict] = []
    questions: asyncio.Queue[dict] = asyncio.Queue()

    async def send(payload: dict) -> None:
        await websocket.send_text(json.dumps(payload))

    async def answer(question: dict) -> None:
        mode = "meeting" if question.get("mode") == "meeting" else "mic"
        provider = question.get("provider")
        if provider not in llm.PROVIDER_LABELS:
            provider = llm.DEFAULT_PROVIDER
        system = MEETING_LISTEN_INSTRUCTION if mode == "meeting" else DEVOPS_SHACK_INSTRUCTION
        user_message = {"role": "user", "content": question["text"]}

        async def emit(text: str) -> None:
            await send({
                "type": "transcript",
                "role": "assistant",
                "provider": provider,
                "text": text,
            })

        async def on_tool(event: dict) -> None:
            await send({"type": "tool_result", **event})

        stream = AnswerStream(emit, watch_marker=(mode == "meeting"))
        log.info("Question (mode=%s, provider=%s)", mode, provider)

        failure = None
        try:
            await llm.run_turn(provider, system, [*history, user_message], stream.feed, on_tool)
            await stream.finish()
        except llm.ProviderError as exc:
            log.warning("Provider error (%s): %s", provider, exc)
            failure = str(exc)
        except WebSocketDisconnect:
            raise
        except Exception as exc:
            log.exception("Answer failed (%s)", provider)
            failure = f"{type(exc).__name__}: {exc}"

        if failure:
            # The failed question is left out of the history so it can be retried.
            await send({"type": "error", "message": failure})
            await send({"type": "turn_complete", "provider": provider, "silent": False})
            return

        reply = SILENT_MARKER if stream.silent else (stream.text or "(no answer)")
        if len(reply) > HISTORY_ANSWER_CHARS:
            reply = reply[:HISTORY_ANSWER_CHARS].rstrip() + " ... (rest of the answer left out)"
        history.extend([user_message, {"role": "assistant", "content": reply}])
        del history[: max(0, len(history) - 2 * HISTORY_TURNS)]
        await send({"type": "turn_complete", "provider": provider, "silent": stream.silent})

    async def worker() -> None:
        # Questions are answered one at a time, in the order they were asked.
        while True:
            await answer(await questions.get())

    async def reader() -> None:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                return
            raw = message.get("text")
            if not raw:
                continue
            try:
                data = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(data, dict) or data.get("type") != "user_text":
                continue
            text = str(data.get("text") or "").strip()
            if text:
                questions.put_nowait({**data, "text": text})

    tasks = {
        asyncio.create_task(reader(), name="browser-reader"),
        asyncio.create_task(worker(), name="answer-worker"),
    }
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            if not task.cancelled() and task.exception():
                raise task.exception()
        log.info("Browser disconnected")
    except WebSocketDisconnect:
        log.info("Browser disconnected")
    except Exception as exc:
        log.exception("Session failed")
        try:
            await send({"type": "error", "message": f"{type(exc).__name__}: {exc}"})
        except Exception:
            pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


FRONTEND = ROOT / "frontend"
if FRONTEND.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND), html=True), name="frontend")
