"""FastAPI backend for DevOps Shack VoiceOps Assistant.

The browser turns speech into text and sends each question over the WebSocket.
The answer is streamed back from the provider picked in the UI: Claude Haiku
or GitHub Copilot. Credentials, URLs and model names come from .env.
"""

import asyncio
import json
import logging
import os
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app import llm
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

app = FastAPI(title="DevOps Shack VoiceOps Assistant", version="2.0.0")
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
    }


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
