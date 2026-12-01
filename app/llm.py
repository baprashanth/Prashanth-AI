"""LLM providers for the VoiceOps assistant: Groq and Google Gemini.

Both are called through their OpenAI-compatible chat-completions API. Every
credential, URL and model name is read from the environment (.env):

Groq (default)
    GROQ_API_KEY            API key
    GROQ_API_URL            default https://api.groq.com/openai/v1
    GROQ_MODEL              default openai/gpt-oss-120b
    GROQ_REASONING_EFFORT   optional: low | medium | high

    The older names COPILOT_TOKEN, COPILOT_API_URL and COPILOT_MODEL are still
    read when the GROQ_* ones are not set.

Gemini
    GEMINI_API_KEY          API key from Google AI Studio (GOOGLE_API_KEY also works)
    GEMINI_API_URL          default https://generativelanguage.googleapis.com/v1beta/openai/
    GEMINI_MODEL            default gemini-3.8-flash
    GEMINI_REASONING_EFFORT optional: low | medium | high
"""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any, Awaitable, Callable

import httpx2
import openai

from app.tools import TOOL_DECLARATIONS, dispatch_tool

OnText = Callable[[str], Awaitable[None]]
OnTool = Callable[[dict], Awaitable[None]]

# For each provider: its UI label, and for every setting the environment
# variables to look in (first one that is set wins) and the default.
PROVIDERS: dict[str, dict[str, Any]] = {
    "groq": {
        "label": "Groq",
        "token": (("GROQ_API_KEY", "COPILOT_TOKEN"), ""),
        "url": (("GROQ_API_URL", "COPILOT_API_URL"), "https://api.groq.com/openai/v1"),
        "model": (("GROQ_MODEL", "COPILOT_MODEL"), "openai/gpt-oss-120b"),
        "effort": (("GROQ_REASONING_EFFORT",), ""),
    },
    "gemini": {
        "label": "Gemini",
        "token": (("GEMINI_API_KEY", "GOOGLE_API_KEY"), ""),
        "url": (("GEMINI_API_URL",), "https://generativelanguage.googleapis.com/v1beta/openai/"),
        "model": (("GEMINI_MODEL",), "gemini-3.8-flash"),
        "effort": (("GEMINI_REASONING_EFFORT",), ""),
    },
}

PROVIDER_LABELS = {key: spec["label"] for key, spec in PROVIDERS.items()}
DEFAULT_PROVIDER = "groq"

# One question may chain a few diagnostics; this only stops a runaway loop.
MAX_TOOL_ROUNDS = 6

OPENAI_TOOLS = [{"type": "function", "function": t} for t in TOOL_DECLARATIONS]

# Idle connections are kept open this long. The SDK default is 5 seconds, so
# without this every question would open a new TLS connection first, which
# costs a second or more behind a corporate proxy.
KEEPALIVE = httpx2.Limits(max_connections=100, max_keepalive_connections=20, keepalive_expiry=300.0)


class ProviderError(Exception):
    """A provider failure whose message is meant to be shown in the UI."""


def setting(provider: str, name: str) -> str:
    """Value of one provider setting ("token", "url", "model" or "effort")."""
    names, default = PROVIDERS[provider][name]
    for env_name in names:
        value = (os.getenv(env_name) or "").strip()
        if value:
            return value
    return default


def _env_name(provider: str, name: str) -> str:
    """The .env variable to mention in messages about a setting."""
    return PROVIDERS[provider][name][0][0]


def _key_hint(provider: str) -> str:
    """Spot a key saved under a name the app does not read (names only, never values)."""
    if setting(provider, "token"):
        return ""
    words = {"groq": ("GROQ",), "gemini": ("GEMINI", "GOOGLE", "GENAI")}[provider]
    known = {name for names, _default in PROVIDERS[provider].values() if isinstance(names, tuple) for name in names}
    lookalikes = sorted(
        name for name, value in os.environ.items()
        if value.strip() and name.upper() not in known and any(word in name.upper() for word in words)
    )
    if not lookalikes:
        return ""
    return f"Found {', '.join(lookalikes)} in the settings; rename it to {_env_name(provider, 'token')}."


def provider_status() -> list[dict]:
    """Non-secret provider summary for /api/health."""
    return [
        {
            "id": provider,
            "label": spec["label"],
            "model": setting(provider, "model"),
            "configured": bool(setting(provider, "token")),
            "hint": _key_hint(provider),
        }
        for provider, spec in PROVIDERS.items()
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
# Clients
# ---------------------------------------------------------------------------

# One client per provider is kept, so its connection stays open between
# questions. It is rebuilt only if the URL or key changes.
_clients: dict[str, tuple[tuple[str, str], openai.AsyncOpenAI]] = {}


def _client(provider: str) -> openai.AsyncOpenAI:
    token = setting(provider, "token")
    if not token:
        raise ProviderError(
            f"{PROVIDER_LABELS[provider]} is not configured. Set "
            f"{_env_name(provider, 'token')} in .env, then restart. {_key_hint(provider)}".strip()
        )

    key = (setting(provider, "url"), token)
    cached = _clients.get(provider)
    if cached and cached[0] == key:
        return cached[1]

    client = openai.AsyncOpenAI(
        api_key=token,
        base_url=key[0],
        http_client=openai.DefaultAsyncHttpxClient(limits=KEEPALIVE),
    )
    _clients[provider] = (key, client)
    return client


async def warm(provider: str) -> None:
    """Open the connection to a provider before the question arrives.

    Called while the question is still being spoken. A cheap request is
    enough: what matters is that the TLS connection is up and stays up.
    """
    try:
        await _client(provider).models.list(timeout=5.0)
    except Exception:  # noqa: BLE001 - best effort; the real request reports problems
        pass


# ---------------------------------------------------------------------------
# One answer
# ---------------------------------------------------------------------------

async def _chat_turn(provider: str, system: str, history: list[dict], relay: _Relay, on_tool: OnTool) -> None:
    client = _client(provider)

    request: dict[str, Any] = {
        "model": setting(provider, "model"),
        "tools": OPENAI_TOOLS,
        "stream": True,
    }
    effort = setting(provider, "effort").lower()
    if effort:
        request["reasoning_effort"] = effort

    messages: list[dict] = [{"role": "system", "content": system}, *history]
    for _ in range(MAX_TOOL_ROUNDS):
        text_parts: list[str] = []
        calls: dict[int, dict[str, Any]] = {}

        stream = await client.chat.completions.create(messages=messages, **request)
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
                    call = calls.setdefault(fragment.index, {"id": "", "name": "", "arguments": "", "extra": None})
                    if fragment.id:
                        call["id"] = fragment.id
                    if fragment.function:
                        if fragment.function.name:
                            call["name"] = fragment.function.name
                        if fragment.function.arguments:
                            call["arguments"] += fragment.function.arguments
                    # Gemini attaches a "thought signature" to a tool call and
                    # rejects the follow-up request unless it is sent back.
                    extra = (fragment.model_extra or {}).get("extra_content")
                    if extra:
                        call["extra"] = extra

        if not calls:
            return

        ordered = [calls[index] for index in sorted(calls)]
        tool_calls = []
        for call in ordered:
            item: dict[str, Any] = {
                "id": call["id"],
                "type": "function",
                "function": {"name": call["name"], "arguments": call["arguments"] or "{}"},
            }
            if call["extra"]:
                item["extra_content"] = call["extra"]
            tool_calls.append(item)

        messages.append({
            "role": "assistant",
            "content": "".join(text_parts) or None,
            "tool_calls": tool_calls,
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


def _describe_api_error(exc: Exception, provider: str) -> str:
    """Turn an SDK error into a message that says which .env setting to look at."""
    label = PROVIDER_LABELS[provider]
    token_var = _env_name(provider, "token")
    url_var = _env_name(provider, "url")
    model_var = _env_name(provider, "model")

    if isinstance(exc, openai.AuthenticationError):
        return f"{label} rejected the API key (HTTP 401). Check {token_var} in .env."
    if isinstance(exc, openai.PermissionDeniedError):
        return f"{label} refused access (HTTP 403). The key in {token_var} lacks permission: {exc.message}"
    if isinstance(exc, openai.NotFoundError):
        return f"{label} returned HTTP 404. Check {model_var} and {url_var} in .env: {exc.message}"
    if isinstance(exc, openai.RateLimitError):
        return f"{label} is rate limiting requests (HTTP 429). Wait a moment and ask again."
    if isinstance(exc, openai.APIStatusError):
        return f"{label} returned HTTP {exc.status_code}: {exc.message}"
    if isinstance(exc, openai.APITimeoutError):
        return f"{label} timed out. Check {url_var} in .env and your network."
    if isinstance(exc, openai.APIConnectionError):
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
    if provider not in PROVIDERS:
        provider = DEFAULT_PROVIDER
    try:
        await _chat_turn(provider, system, history, _Relay(on_text), on_tool)
    except openai.OpenAIError as exc:
        raise ProviderError(_describe_api_error(exc, provider)) from exc
