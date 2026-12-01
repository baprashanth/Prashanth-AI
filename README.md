# DevOps Shack VoiceOps Assistant

A DevOps Shack–branded real-time AI voice assistant for DevOps learning, troubleshooting guidance, and safe local diagnostics.

Spoken questions are recorded by the browser and turned into text by a speech-to-text model (for example Groq Whisper), then sent over WebSocket to a FastAPI backend. The backend streams the answer back from the AI model you pick in the UI — **Groq** (the default) or **Gemini** — and exposes a small set of read-only DevOps tools. API keys, URLs and model names live in `.env`.

Two capture modes are available from the **Audio source** selector:

| Mode | Input | Output |
| --- | --- | --- |
| **Meeting tab** (default) | Audio of a shared Chrome tab running Google Meet or Teams — only the remote participants | Text answers displayed on screen |
| **My microphone** | The local microphone | Text answer, optionally read aloud by the browser |

In both modes you can also type a question in the box under the conversation.

See [Meeting-tab mode](#meeting-tab-mode) for how the tab capture works.

## Windows screen-sharing privacy

An optional Windows desktop window requests capture exclusion so that supported
screen-sharing applications do not show it when sharing the entire screen.
The regular browser page is **not protected**. Windows capture protection is
not guaranteed against every capture method: test with your meeting app and a
second participant or device before showing sensitive content. Other windows,
taskbar buttons or previews, notifications, popups, and sounds are not protected.

### Protected Chrome window

On Windows, start the server and open `http://localhost:8000` in Chrome. Click
**Open protected Chrome** to launch a separate Chrome window using Invisiwind.
The original browser window remains unprotected. The new window uses a temporary,
separate Chrome profile, so meeting-tab capture across profiles may not work;
test both audio and screen sharing with your meeting app. It closes when the
server stops or its protection is lost. A `?protected=1` URL alone does not
enable protection.

This mode requires Google Chrome and
[Invisiwind v2.1.0](https://github.com/radiantly/Invisiwind/releases/tag/v2.1.0).
Extract the official portable release into
`%LOCALAPPDATA%\VoiceOps\Invisiwind\v2.1.0`, or set `INVISIWIND_EXE` to the
full path of its executable before starting the server. Invisiwind uses
cross-process code execution, which may be blocked by antivirus or organizational
security policy; do not bypass those protections.

### Protected desktop window

The desktop mode requires Windows 10 version 2004 or later and the Microsoft
Edge WebView2 Runtime. First start the server with `.\run-local.ps1`. Then, in
another PowerShell window:

If using `uv`:

```powershell
uv pip install --python .\.venv\Scripts\python.exe -r requirements-desktop.txt
.\.venv\Scripts\python.exe -m app.desktop
```

Otherwise:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements-desktop.txt
.\.venv\Scripts\python.exe -m app.desktop
```

The launcher will not display the window if Windows rejects capture exclusion.
The desktop window uses WebView2, not Chrome: typed questions work, but browser
speech recognition and meeting-tab audio capture may not be supported. Use the
normal browser mode for those features; its window will be visible if you share
the whole screen.

## Project structure

```text
devops-shack-voiceops-assistant/
│
├── app/
│   ├── __init__.py
│   ├── server.py
│   ├── llm.py
│   ├── stt.py
│   ├── persona.py
│   └── tools.py
│
├── frontend/
│   ├── index.html
│   ├── main.js
│   └── pcm-processor.js
│
├── assets/
│   └── README.md
│
├── docs/
│   ├── ARCHITECTURE.md
│   ├── LOCAL_SETUP.md
│   ├── DOCKER_COMPOSE.md
│   └── TOOLS.md
│
├── Dockerfile
├── compose.yaml
├── compose.safe.yaml
│
├── pyproject.toml
├── uv.lock
├── requirements.txt
│
├── .python-version
├── .gitignore
├── .dockerignore
│
├── run-local.sh
├── run-local.ps1
│
└── README.md
```

## What the demo can do

- Voice or typed conversation answered by Groq or Gemini, switchable in the UI at any time
- Detailed interview-style answers: explanation, root cause, solution, and code explained line by line
- DevOps Shack–branded frontend
- Explain Linux, Docker, Kubernetes, Jenkins, CI/CD, networking, and troubleshooting concepts
- Check CPU usage
- Check memory usage
- Check disk usage
- Check TCP ports
- Check HTTP/HTTPS endpoints
- List running Docker containers when Docker socket access is explicitly enabled
- Show transcripts and tool activity in the UI

The project intentionally exposes only read-only diagnostics. It does not provide arbitrary shell execution or destructive infrastructure actions.

## Meeting-tab mode

In this mode the page never requests the microphone. It calls
`navigator.mediaDevices.getDisplayMedia()` and listens only to the audio of the tab
you select, so the assistant hears the far end of the call and nothing you say.
Each spoken question is recorded and sent to the backend for speech-to-text (see
[Speech-to-text](#speech-to-text)).

To start a session:

1. Open the Google Meet or Microsoft Teams call in a **Chrome tab** (the browser
   client, not the desktop app — a desktop app cannot be tab-captured).
2. Open `http://localhost:8000`, leave **Audio source** on *Meeting tab*, and
   click **Share meeting tab**.
3. In Chrome's picker choose the **Chrome Tab** section, select the call tab, and
   switch on **Also share tab audio**. Without that checkbox the stream has no
   audio track and the app reports an error.
4. Questions asked by the remote participants appear as transcript bubbles, and
   the assistant's answers are written underneath them as text.

A question is sent as soon as the speaker stops: after about 0.7 seconds of
silence on the microphone and about 1.5 seconds on a meeting tab, where people
pause mid-question. The timings are `SEND_AFTER_MS` in `frontend/main.js`.

Notes and limits:

- The video part of the shared tab is requested only because Chrome ties the
  "share tab audio" option to it. No video is rendered or sent to the backend.
- The assistant produces no speech in this mode, so nothing is ever played back
  into the call.
- Ending the share from Chrome's sharing bar stops the session.
- Firefox and Safari do not support tab audio capture; use a current Chrome or Edge.
- If speech-to-text fails the app says so, and you can type questions instead.
- Tab audio is captured after the meeting app's own mixing, so all remote
  speakers arrive on one stream and are not separated per person.
- Recording or processing other participants' audio is subject to the consent
  rules of your jurisdiction and employer. Tell the other participants.

## Speech-to-text

The page records each spoken question (microphone or shared tab), detects when
the speaker stops, and posts the clip to the backend, which sends it to the
speech-to-text model set by `STT_MODEL`. By default this reuses the
Groq URL and key (`GROQ_API_URL`, `GROQ_API_KEY`), so a Groq key covers both the
answers and the speech-to-text (`whisper-large-v3-turbo`). The question
typically appears 1.5 to 2 seconds after the speaker stops.

- The model is given a list of DevOps terms (`VOCABULARY` in `app/stt.py`), and
  remaining mishearings ("cube control", "engine x", "terror form") are corrected
  in the browser (`TECH_TERMS` in `frontend/main.js`).
- The recorded audio of each question is sent to the speech-to-text provider.
  Nothing is stored by this app.
- Set `STT_MODEL=none` to use the browser's own speech recognition instead. The
  app also falls back to it when the speech-to-text service rejects the settings.
  Browser recognition needs a current Chrome or Edge and can be slow or blocked
  on corporate networks.

## Architecture

```text
Shared meeting tab audio  or  browser microphone
      |
      |
      | recorded question -> speech-to-text model (speech -> text)
      v
Browser UI  <---- typed questions
      |
      | WebSocket (question text, chosen model)
      v
FastAPI / Uvicorn
      |
      +---------------------> Read-only DevOps tools
      |
      v
Groq  or  Gemini (OpenAI-compatible chat API)
      |
      | streamed text answer
      v
On-screen transcript  /  browser read-aloud (mic mode)
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the detailed flow.

## Prerequisites

### Native local execution

- Python 3.11 or newer
- Internet connection
- A Groq API key and/or a Google Gemini API key (a Groq key is also used for speech-to-text)
- Current Chrome or Edge (speech recognition and tab audio capture)
- `uv` recommended

### Docker Compose execution

- Docker Engine or Docker Desktop
- Docker Compose v2 (`docker compose`)
- Internet connection
- A Groq API key and/or a Google Gemini API key (a Groq key is also used for speech-to-text)

No Node.js, database, Kubernetes cluster, or cloud account is required for the local demo.

## Configure the application

Create a file named `.env` in the project root with the settings below. Fill in
the API key for each model you want to pick in the UI; a model you leave
empty simply reports that it is not configured when selected.

```env
# --- Groq (UI option "Groq", the default) ---
# Key from https://console.groq.com -> API Keys.
GROQ_API_KEY=
GROQ_API_URL=https://api.groq.com/openai/v1
GROQ_MODEL=openai/gpt-oss-120b
# Optional: low | medium | high. Lower answers faster.
# GROQ_REASONING_EFFORT=low

# --- Gemini (UI option "Gemini") ---
# Key from https://aistudio.google.com -> Get API key.
GEMINI_API_KEY=
GEMINI_API_URL=https://generativelanguage.googleapis.com/v1beta/openai/
GEMINI_MODEL=gemini-3.8-flash
# Optional: low | medium | high. Lower answers faster.
# GEMINI_REASONING_EFFORT=low

# --- Speech-to-text (spoken questions) ---
# Transcription model at an OpenAI-compatible endpoint. "none" uses the
# browser's own speech recognition instead.
STT_MODEL=whisper-large-v3-turbo
# Leave these empty to reuse the Groq URL and key above.
STT_API_URL=
STT_TOKEN=
STT_LANGUAGE=en

# --- Application ---
# Past question/answer pairs sent along with each new question, and how many
# characters of each past answer are kept (answers are long; this keeps
# requests inside the provider's tokens-per-minute limit).
HISTORY_TURNS=6
HISTORY_ANSWER_CHARS=600
LOG_LEVEL=INFO
DOCKER_SOCKET=/var/run/docker.sock
```

Never commit `.env`. Restart the server after changing it.

Notes:

- Both models are called through their OpenAI-compatible chat API, so the URL
  and model name of either can be changed in `.env` without touching code.
- An existing `.env` that still uses `COPILOT_TOKEN`, `COPILOT_API_URL` and
  `COPILOT_MODEL` keeps working: they are read as the Groq settings when the
  `GROQ_*` names are not set.
- Model names change over time. If a model is retired, the app reports HTTP 404
  and names the setting to update.
- `GET /api/health` shows which models are configured, without revealing keys.

# Option A — Run locally with `uv`

Install the locked dependencies:

```bash
uv sync --frozen
```

Start the application:

```bash
uv run uvicorn app.server:app --host 0.0.0.0 --port 8000
```

Or on Linux/macOS/WSL:

```bash
./run-local.sh
```

On PowerShell:

```powershell
.\run-local.ps1
```

Open:

```text
http://localhost:8000
```

Health endpoint:

```text
http://localhost:8000/api/health
```

Detailed native setup: [`docs/LOCAL_SETUP.md`](docs/LOCAL_SETUP.md).

# Option B — Run locally with Python `venv` + pip

Linux/macOS/WSL:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m uvicorn app.server:app --host 0.0.0.0 --port 8000
```

Windows PowerShell:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m uvicorn app.server:app --host 0.0.0.0 --port 8000
```

# Option C — Run with Docker Compose

Standard demo, including Docker-container visibility:

```bash
docker compose up --build
```

Open:

```text
http://localhost:8000
```

Useful commands:

```bash
docker compose ps
docker compose logs -f voiceops
docker compose down
```

The standard `compose.yaml` mounts `/var/run/docker.sock` so the read-only Docker tool can list running containers through the Docker Engine API.

**Security note:** Docker socket access is highly privileged even when bind-mounted with `:ro`. Use this only on a trusted local demo machine.

For a Compose run without Docker socket access:

```bash
docker compose -f compose.safe.yaml up --build
```

Detailed Compose setup: [`docs/DOCKER_COMPOSE.md`](docs/DOCKER_COMPOSE.md).

## Important `localhost` behavior in Docker

When the application runs natively:

```text
localhost -> your host machine
```

When the application runs in Docker:

```text
localhost -> the VoiceOps container
```

To reach a service running on your host from the Compose version, use:

```text
host.docker.internal
```

Examples:

```text
Check port 8080 on host.docker.internal.
Check http://host.docker.internal:8080/health.
```

## Demo prompts

After clicking **Start Live Session**, try:

```text
What's my CPU usage?
Check memory usage.
Check disk space.
Show running Docker containers.
Check port 8080 on host.docker.internal.
Check http://host.docker.internal:8080/health.
Explain CrashLoopBackOff.
What's the difference between a Docker image and a container?
How would you troubleshoot a failed Jenkins pipeline?
```

For conceptual DevOps questions, the selected model answers directly. For supported diagnostics, it can invoke a read-only tool and the UI displays the tool activity and result.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — application and runtime architecture
- [`docs/LOCAL_SETUP.md`](docs/LOCAL_SETUP.md) — native local execution
- [`docs/DOCKER_COMPOSE.md`](docs/DOCKER_COMPOSE.md) — Docker Compose execution
- [`docs/TOOLS.md`](docs/TOOLS.md) — read-only tool behavior and boundaries
