# DevOps Shack VoiceOps Assistant

A DevOps Shack–branded real-time AI voice assistant for DevOps learning, troubleshooting guidance, and safe local diagnostics.

The browser turns speech into text and sends each question over WebSocket to a FastAPI backend. The backend streams the answer back from the AI model you pick in the UI — **Claude Haiku** or **GitHub Copilot** — and exposes a small set of read-only DevOps tools. Tokens, URLs and model names live in `.env`.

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
│   ├── persona.py
│   └── tools.py
│
├── frontend/
│   ├── index.html
│   └── main.js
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

- Voice or typed conversation answered by Claude Haiku or GitHub Copilot, switchable in the UI at any time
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
`navigator.mediaDevices.getDisplayMedia()` and transcribes the audio of the tab you
select with the browser's speech recognition, so the assistant hears the far end
of the call and nothing you say. Only the transcript text is sent to the backend.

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

The **Wait after speaker stops** slider (1–10 seconds, default 3) sets how long
the speaker must be silent before the question is sent for an answer. Raise it
if answers start while the speaker is only pausing mid-question; lower it for
faster answers.

Notes and limits:

- The video part of the shared tab is requested only because Chrome ties the
  "share tab audio" option to it. No video is rendered or sent to the backend.
- The assistant produces no speech in this mode, so nothing is ever played back
  into the call.
- Ending the share from Chrome's sharing bar stops the session.
- Firefox and Safari do not support tab audio capture; use a current Chrome or Edge.
- Speech-to-text is done by the browser's own speech service. If that service is
  blocked on your network the app says so, and you can type questions instead.
- Tab audio is captured after the meeting app's own mixing, so all remote
  speakers arrive on one stream and are not separated per person.
- Recording or processing other participants' audio is subject to the consent
  rules of your jurisdiction and employer. Tell the other participants.

## Architecture

```text
Shared meeting tab audio  or  browser microphone
      |
      |
      | browser speech recognition (speech -> text)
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
Claude Haiku (Anthropic SDK)  or  GitHub Copilot (OpenAI-compatible API)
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
- An Anthropic API key (Claude Haiku) and/or a GitHub Copilot token and URL
- Current Chrome or Edge (speech recognition and tab audio capture)
- `uv` recommended

### Docker Compose execution

- Docker Engine or Docker Desktop
- Docker Compose v2 (`docker compose`)
- Internet connection
- An Anthropic API key (Claude Haiku) and/or a GitHub Copilot token and URL

No Node.js, database, Kubernetes cluster, or cloud account is required for the local demo.

## Configure the application

Create a file named `.env` in the project root with the settings below. Fill in
the token and URL for each model you want to pick in the UI; a model you leave
empty simply reports that it is not configured when selected.

```env
# --- Claude Haiku (UI option "Claude Haiku") ---
# Token: an Anthropic API key. For a company gateway that issues a bearer
# token instead, leave ANTHROPIC_API_KEY empty and set ANTHROPIC_AUTH_TOKEN.
ANTHROPIC_API_KEY=
ANTHROPIC_AUTH_TOKEN=
# URL: leave empty for https://api.anthropic.com, or set your gateway URL.
ANTHROPIC_BASE_URL=
HAIKU_MODEL=claude-haiku-5-5
# low | medium | high. low answers fastest. "none" omits the setting.
HAIKU_EFFORT=low

# --- GitHub Copilot (UI option "GitHub Copilot") ---
# Any OpenAI-compatible endpoint: the app calls <COPILOT_API_URL>/chat/completions
COPILOT_API_URL=https://api.githubcopilot.com
# Token: sent as "Authorization: Bearer <token>".
COPILOT_TOKEN=
# A model name your endpoint serves.
COPILOT_MODEL=gpt-5
# Optional extra request headers, as a JSON object, if your endpoint needs any.
# COPILOT_EXTRA_HEADERS={"Header-Name": "value"}

# --- Application ---
# Past question/answer pairs sent along with each new question.
HISTORY_TURNS=6
LOG_LEVEL=INFO
DOCKER_SOCKET=/var/run/docker.sock
```

Never commit `.env`. Restart the server after changing it.

Notes on the GitHub Copilot option:

- It speaks the OpenAI chat-completions format, so `COPILOT_API_URL` can be any
  endpoint of that kind your token is valid for.
- GitHub does not publish a plain token-and-URL chat API for Copilot. Whether
  `https://api.githubcopilot.com` accepts your token, and which headers it wants,
  depends on how the token was issued — use `COPILOT_EXTRA_HEADERS` for the latter.
- `GET /api/health` shows which models are configured, without revealing tokens.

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
