"""LLM providers for the VoiceOps assistant: Claude Haiku and GitHub Copilot.

Every credential, URL and model name is read from the environment (.env):

Claude Haiku (Anthropic SDK)
    ANTHROPIC_API_KEY     API key (or ANTHROPIC_AUTH_TOKEN for a bearer-token gateway)
    ANTHROPIC_BASE_URL    API URL; leave unset for https://api.anthropic.com
    HAIKU_MODEL           default claude-haiku-5-5
    HAIKU_EFFORT          low | medium | high | none (default low; none omits the setting)

GitHub Copilot (any OpenAI-compatible chat-completions endpoint)
    COPILOT_TOKEN         bearer token
    COPILOT_API_URL       base URL; "/chat/completions" is appended to it
    COPILOT_MODEL         model name the endpoint serves
    COPILOT_EXTRA_HEADERS optional JSON object of extra request headers
"""

from __future__ import annotations

import asyncio
import json
import os
from functools import lru_cache
from typing import Any, Awaitable, Callable

import anthropic
import openai

from app.tools import TOOL_DECLARATIONS, dispatch_tool

OnText = Callable[[str], Awaitable[None]]
OnTool = Callable[[dict], Awaitable[None]]

PROVIDER_LABELS = {
    "claude": "Claude Haiku",
    "copilot": "GitHub Copilot",
}
DEFAULT_PROVIDER = "claude"

DEFAULT_HAIKU_MODEL = "claude-haiku-5-5"
DEFAULT_COPILOT_URL = "https://api.githubcopilot.com"
DEFAULT_COPILOT_MODEL = "gpt-5"

# Room for a long answer plus the model's own reasoning; responses are streamed.
CLAUDE_MAX_TOKENS = 64000

# One question may chain a few diagnostics; this only stops a runaway loop.
MAX_TOOL_ROUNDS = 6

CLAUDE_TOOLS = [
    {"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
    for t in TOOL_DECLARATIONS
]
OPENAI_TOOLS = [{"type": "function", "function": t} for t in TOOL_DECLARATIONS]


class ProviderError(Exception):
    """A provider failure whose message is meant to be shown in the UI."""


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, "").strip() or default


def provider_status() -> list[dict]:
    """Non-secret provider summary for /api/health."""
    return [
        {
            "id": "claude",
            "label": PROVIDER_LABELS["claude"],
            "model": _env("HAIKU_MODEL", DEFAULT_HAIKU_MODEL),
            "configured": bool(_env("ANTHROPIC_API_KEY") or _env("ANTHROPIC_AUTH_TOKEN")),
        },
        {
            "id": "copilot",
            "label": PROVIDER_LABELS["copilot"],
            "model": _env("COPILOT_MODEL", DEFAULT_COPILOT_MODEL),
            "configured": bool(_env("COPILOT_TOKEN")),
        },
    ]


class _Relay:
    """Forwards answer text, separating the text written before and after a tool call."""

    def __init__(self, on_text: OnText):
        self._on_text = on_text
        self._wrote = False
        self._break_next = False

    async def text(self, delta: str) -> None:
        if not delta:
            return
        if self._break_next:
            delta = "\n\n" + delta
            self._break_next = False
        self._wrote = True
        await self._on_text(delta)

    def tool_round_done(self) -> None:
        self._break_next = self._wrote


async def _run_tool(name: str, args: Any, on_tool: OnTool) -> str:
    """Run one read-only diagnostic and return its result as a JSON string."""
    try:
        if not isinstance(args, dict):
            raise ValueError("Tool arguments were not a JSON object.")
        event, result = await asyncio.to_thread(dispatch_tool, name, args)
    except Exception as exc:
        summary = f"Tool '{name}' could not run: {exc}"
        event = {
            "name": name,
            "title": name,
            "summary": summary,
            "command": name,
            "details": "",
            "ok": False,
        }
        result = {"result": "failed", "summary": summary}
    await on_tool(event)
    return json.dumps(result)


# ---------------------------------------------------------------------------
# Claude Haiku
# ---------------------------------------------------------------------------

@lru_cache(maxsize=1)
def _claude_client() -> anthropic.AsyncAnthropic:
    # A blank "NAME=" line in .env would otherwise reach the SDK as an empty
    # key or URL instead of falling back to its default.
    for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"):
        if name in os.environ and not os.environ[name].strip():
            del os.environ[name]
    return anthropic.AsyncAnthropic()


async def _claude_turn(system: str, history: list[dict], relay: _Relay, on_tool: OnTool) -> None:
    client = _claude_client()
    request: dict[str, Any] = {
        "model": _env("HAIKU_MODEL", DEFAULT_HAIKU_MODEL),
        "max_tokens": CLAUDE_MAX_TOKENS,
        "system": system,
        "tools": CLAUDE_TOOLS,
    }
    effort = _env("HAIKU_EFFORT", "low").lower()
    if effort != "none":
        request["output_config"] = {"effort": effort}

    messages = list(history)
    for _ in range(MAX_TOOL_ROUNDS):
        async with client.messages.stream(messages=messages, **request) as stream:
            async for text in stream.text_stream:
                await relay.text(text)
            message = await stream.get_final_message()

        if message.stop_reason == "refusal":
            raise ProviderError("Claude declined to answer this request.")

        tool_uses = [block for block in message.content if block.type == "tool_use"]
        if not tool_uses or message.stop_reason == "max_tokens":
            # Finished, or the reply was cut off mid tool call: nothing to run.
            return

        results = []
        for block in tool_uses:
            results.append({
                "type": "tool_result",
                "tool_use_id": block.id,
                "content": await _run_tool(block.name, block.input, on_tool),
            })
        # The assistant turn goes back unmodified, with every result in one user turn.
        messages.append({"role": "assistant", "content": message.content})
        messages.append({"role": "user", "content": results})
        relay.tool_round_done()

    raise ProviderError("Stopped: the model kept calling tools without answering.")


# ---------------------------------------------------------------------------
# GitHub Copilot (OpenAI-compatible chat completions)
# ---------------------------------------------------------------------------

@lru_cache(maxsize=1)
def _copilot_client() -> openai.AsyncOpenAI:
    token = _env("COPILOT_TOKEN")
    if not token:
        raise ProviderError(
            "GitHub Copilot is not configured. Set COPILOT_TOKEN and "
            "COPILOT_API_URL in .env, then restart."
        )

    headers = None
    raw_headers = _env("COPILOT_EXTRA_HEADERS")
    if raw_headers:
        try:
            headers = json.loads(raw_headers)
        except ValueError:
            headers = None
        if not isinstance(headers, dict) or not all(isinstance(v, str) for v in headers.values()):
            raise ProviderError(
                'COPILOT_EXTRA_HEADERS in .env must be a JSON object of strings, '
                'for example {"Header-Name": "value"}.'
            )

    return openai.AsyncOpenAI(
        api_key=token,
        base_url=_env("COPILOT_API_URL", DEFAULT_COPILOT_URL),
        default_headers=headers,
    )


async def _copilot_turn(system: str, history: list[dict], relay: _Relay, on_tool: OnTool) -> None:
    client = _copilot_client()
    model = _env("COPILOT_MODEL", DEFAULT_COPILOT_MODEL)

    messages: list[dict] = [{"role": "system", "content": system}, *history]
    for _ in range(MAX_TOOL_ROUNDS):
        text_parts: list[str] = []
        calls: dict[int, dict[str, str]] = {}

        stream = await client.chat.completions.create(
            model=model,
            messages=messages,
            tools=OPENAI_TOOLS,
            stream=True,
        )
        async with stream:
            async for chunk in stream:
                if not chunk.choices:
                    continue
                delta = chunk.choices[0].delta
                if delta is None:
                    continue
                if delta.content:
                    text_parts.append(delta.content)
                    await relay.text(delta.content)
                # A tool call arrives in fragments keyed by index.
                for fragment in delta.tool_calls or []:
                    call = calls.setdefault(fragment.index, {"id": "", "name": "", "arguments": ""})
                    if fragment.id:
                        call["id"] = fragment.id
                    if fragment.function:
                        if fragment.function.name:
                            call["name"] = fragment.function.name
                        if fragment.function.arguments:
                            call["arguments"] += fragment.function.arguments

        if not calls:
            return

        ordered = [calls[index] for index in sorted(calls)]
        messages.append({
            "role": "assistant",
            "content": "".join(text_parts) or None,
            "tool_calls": [
                {
                    "id": call["id"],
                    "type": "function",
                    "function": {"name": call["name"], "arguments": call["arguments"] or "{}"},
                }
                for call in ordered
            ],
        })
        for call in ordered:
            try:
                args = json.loads(call["arguments"] or "{}")
            except ValueError:
                args = None
            messages.append({
                "role": "tool",
                "tool_call_id": call["id"],
                "content": await _run_tool(call["name"], args, on_tool),
            })
        relay.tool_round_done()

    raise ProviderError("Stopped: the model kept calling tools without answering.")


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def _describe_api_error(sdk: Any, exc: Exception, label: str, token_var: str, url_var: str, model_var: str) -> str:
    """Turn an SDK error into a message that says which .env setting to look at."""
    if isinstance(exc, sdk.AuthenticationError):
        return f"{label} rejected the credentials (HTTP 401). Check {token_var} in .env."
    if isinstance(exc, sdk.PermissionDeniedError):
        return f"{label} refused access (HTTP 403). The token in {token_var} lacks permission: {exc.message}"
    if isinstance(exc, sdk.NotFoundError):
        return f"{label} returned HTTP 404. Check {model_var} and {url_var} in .env: {exc.message}"
    if isinstance(exc, sdk.RateLimitError):
        return f"{label} is rate limiting requests (HTTP 429). Wait a moment and ask again."
    if isinstance(exc, sdk.APIStatusError):
        return f"{label} returned HTTP {exc.status_code}: {exc.message}"
    if isinstance(exc, sdk.APITimeoutError):
        return f"{label} timed out. Check {url_var} in .env and your network."
    if isinstance(exc, sdk.APIConnectionError):
        return (
            f"Could not reach {label}. Check {url_var} in .env and that your "
            f"network, proxy or firewall allows the connection. ({exc})"
        )
    return f"{label} failed: {type(exc).__name__}: {exc}"


async def run_turn(provider: str, system: str, history: list[dict], on_text: OnText, on_tool: OnTool) -> None:
    """Answer the last user message in `history`, streaming text through `on_text`.

    `history` is a list of plain {"role": "user"|"assistant", "content": str}
    messages. Diagnostics the model runs are reported through `on_tool`.
    Raises ProviderError with a user-facing message when the provider fails.
    """
    relay = _Relay(on_text)
    if provider == "copilot":
        try:
            await _copilot_turn(system, history, relay, on_tool)
        except openai.OpenAIError as exc:
            raise ProviderError(_describe_api_error(
                openai, exc, PROVIDER_LABELS["copilot"],
                "COPILOT_TOKEN", "COPILOT_API_URL", "COPILOT_MODEL",
            )) from exc
        return

    try:
        await _claude_turn(system, history, relay, on_tool)
    except TypeError as exc:
        # How the SDK reports that it found no key or token to send.
        if "authentication method" not in str(exc):
            raise
        raise ProviderError(
            "Claude Haiku is not configured. Set ANTHROPIC_API_KEY (and "
            "ANTHROPIC_BASE_URL if you use a gateway) in .env, then restart."
        ) from exc
    except anthropic.AnthropicError as exc:
        raise ProviderError(_describe_api_error(
            anthropic, exc, PROVIDER_LABELS["claude"],
            "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HAIKU_MODEL",
        )) from exc
