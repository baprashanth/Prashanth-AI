"""Speech-to-text for spoken questions.

The browser records each spoken question and posts it here as a WAV clip. The
clip goes to an OpenAI-compatible transcription API (for example Groq Whisper),
which is quicker and far better with DevOps vocabulary than the browser's own
speech recognition. Settings come from .env:

  STT_MODEL     transcription model; "none" turns this off and the browser's
                speech recognition is used instead
  STT_API_URL   defaults to the Groq URL (GROQ_API_URL)
  STT_TOKEN     defaults to the Groq key (GROQ_API_KEY)
  STT_LANGUAGE  spoken language code, default "en"
"""

from __future__ import annotations

import os
import re

import httpx2
import openai

from app import llm

DEFAULT_STT_MODEL = "whisper-large-v3-turbo"
DISABLED = {"none", "off", "browser"}

# Largest clip accepted from the browser (a minute of speech is about 2 MB).
MAX_CLIP_BYTES = 12 * 1024 * 1024

# Whisper uses this text as context, which steers it toward these spellings.
VOCABULARY = (
    "DevOps interview questions. Kubernetes, kubectl, pod, CrashLoopBackOff, "
    "ImagePullBackOff, Deployment, StatefulSet, DaemonSet, ConfigMap, Ingress, "
    "etcd, kubelet, Helm, Docker, Dockerfile, Jenkins, Jenkinsfile, GitHub Actions, "
    "GitLab CI/CD, Argo CD, Terraform, Ansible, NGINX, Prometheus, Grafana, "
    "SonarQube, AWS, EC2, S3, EKS, IAM, VPC, Linux, YAML."
)

# Segments less confident than this are dropped: they are almost always text
# the model made up for a clip that held no speech.
MIN_SEGMENT_LOGPROB = -0.8

# What Whisper typically invents for silence or noise.
_PHANTOM_PHRASES = {
    "", "you", "thank you", "thanks", "thank you very much", "thanks for watching",
    "thank you for watching", "bye", "bye bye", "okay", "so", "uh", "um", "hmm",
}


# Idle connections are kept open this long (the SDK default is 5 seconds).
KEEPALIVE = httpx2.Limits(max_connections=20, max_keepalive_connections=5, keepalive_expiry=300.0)


class SpeechError(Exception):
    """Transcription failed; the message is safe to show in the UI.

    `permanent` means retrying cannot help (wrong token, URL or model), so the
    browser should go back to its own speech recognition.
    """

    def __init__(self, message: str, permanent: bool = False):
        super().__init__(message)
        self.permanent = permanent


def _env(name: str, default: str = "") -> str:
    return (os.getenv(name) or "").strip() or default


def _settings() -> dict[str, str]:
    return {
        "model": _env("STT_MODEL", DEFAULT_STT_MODEL),
        "url": _env("STT_API_URL") or llm.setting("groq", "url"),
        "token": _env("STT_TOKEN") or llm.setting("groq", "token"),
        "language": _env("STT_LANGUAGE", "en"),
    }


def status() -> dict:
    """What /api/health reports. Never includes the token."""
    cfg = _settings()
    enabled = cfg["model"].lower() not in DISABLED
    return {
        "configured": bool(enabled and cfg["url"] and cfg["token"]),
        "model": cfg["model"] if enabled else None,
    }


# One client is kept so the connection to the API stays open between
# questions; a new connection costs a noticeable part of a second.
_client: openai.AsyncOpenAI | None = None
_client_key: tuple[str, str] | None = None


def _get_client(cfg: dict[str, str]) -> openai.AsyncOpenAI:
    global _client, _client_key
    key = (cfg["url"], cfg["token"])
    if _client is None or _client_key != key:
        _client = openai.AsyncOpenAI(
            base_url=cfg["url"],
            api_key=cfg["token"],
            max_retries=1,
            timeout=20.0,
            http_client=openai.DefaultAsyncHttpxClient(limits=KEEPALIVE),
        )
        _client_key = key
    return _client


def _field(item, name: str):
    return item.get(name) if isinstance(item, dict) else getattr(item, name, None)


def _clean(result) -> str:
    """Join the confident segments and drop text invented for non-speech."""
    segments = _field(result, "segments") or []
    if segments:
        kept = []
        for segment in segments:
            logprob = _field(segment, "avg_logprob")
            if logprob is not None and logprob < MIN_SEGMENT_LOGPROB:
                continue
            kept.append(str(_field(segment, "text") or "").strip())
        text = " ".join(part for part in kept if part)
    else:
        text = str(_field(result, "text") or "")

    text = re.sub(r"\s+", " ", text).strip()
    if re.sub(r"[^a-z ]", "", text.lower()).strip() in _PHANTOM_PHRASES:
        return ""
    return text


async def transcribe(audio: bytes) -> str:
    """Return the words spoken in a WAV clip ("" when it holds no speech)."""
    cfg = _settings()
    if not status()["configured"]:
        raise SpeechError(
            "Speech-to-text is not configured. Set STT_MODEL, STT_API_URL and STT_TOKEN in .env.",
            permanent=True,
        )

    try:
        result = await _get_client(cfg).audio.transcriptions.create(
            model=cfg["model"],
            file=("question.wav", audio, "audio/wav"),
            language=cfg["language"],
            prompt=VOCABULARY,
            response_format="verbose_json",
            temperature=0,
        )
    except openai.AuthenticationError as exc:
        raise SpeechError(
            "The speech-to-text service rejected the token (HTTP 401). Check STT_TOKEN in .env.",
            permanent=True,
        ) from exc
    except openai.NotFoundError as exc:
        raise SpeechError(
            f"The speech-to-text service has no model \"{cfg['model']}\" at this URL (HTTP 404). "
            "Check STT_MODEL and STT_API_URL in .env.",
            permanent=True,
        ) from exc
    except openai.RateLimitError as exc:
        raise SpeechError("The speech-to-text service is rate limiting this key (HTTP 429). Wait a moment.") from exc
    except openai.APIStatusError as exc:
        raise SpeechError(
            f"The speech-to-text service returned HTTP {exc.status_code}: {exc.message}",
            permanent=exc.status_code in (400, 403, 405, 422),
        ) from exc
    except openai.APIConnectionError as exc:
        raise SpeechError(f"Could not reach the speech-to-text service at {cfg['url']}.") from exc

    return _clean(result)


async def warm() -> None:
    """Open the connection to the speech-to-text service ahead of the clip."""
    if not status()["configured"]:
        return
    try:
        await _get_client(_settings()).models.list(timeout=5.0)
    except Exception:  # noqa: BLE001 - best effort; transcribe() reports real problems
        pass
