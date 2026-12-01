# Architecture

## DevOps Shack VoiceOps Assistant

The application is intentionally small so the voice flow is easy to understand and demo.

```text
User  /  shared meeting tab
  |
  | audio -> recorded question -> speech-to-text model -> text   (or a typed question)
  v
Browser UI
  |
  | WebSocket (question text + chosen model upstream / streamed answer text downstream)
  v
FastAPI + Uvicorn
  |
  +------------------------+
  |                        |
  |                        +--> Read-only DevOps tools
  |                             - CPU
  |                             - memory
  |                             - disk
  |                             - TCP port
  |                             - HTTP endpoint
  |                             - Docker container listing
  |
  v
app/llm.py -- model picked in the UI
  |
  +--> Groq     (OpenAI-compatible chat completions, the default)
  |
  +--> Gemini   (OpenAI-compatible chat completions)
  |
  v
Streaming text answer
  |
  v
On-screen transcript, optionally read aloud by the browser
```

## Main components

### `frontend/`
Runs in the browser. It records each question spoken on the microphone or the shared tab, has the backend turn it into text (`POST /api/transcribe`, `app/stt.py`; the browser's own speech recognition is the fallback), sends each question (with the selected model) over a WebSocket, shows the streamed answer and tool activity, and can read answers aloud in microphone mode. Questions can also be typed.

### `app/server.py`
The FastAPI application. It serves the frontend, exposes `/api/health`, accepts the `/ws` WebSocket, keeps the recent conversation for each browser session, answers questions one at a time, and relays the streamed answer and tool activity.

### `app/llm.py`
The two model providers. It reads API keys, URLs and model names from the environment, streams the answer from Groq or Gemini, and runs the read-only tools the model asks for.

### `app/persona.py`
Contains the DevOps Shack system instruction. It defines the assistant as a read-only DevOps learning and troubleshooting assistant and prevents it from pretending that external systems are connected when they are not.

### `app/tools.py`
Contains the read-only DevOps tools. These tools intentionally avoid arbitrary shell execution and destructive operations.

## Local versus Docker behavior

When running natively, `localhost` refers to the host machine.

When running in Docker, `localhost` refers to the voice-assistant container. The Compose configuration therefore adds `host.docker.internal`, which can be used to reach services running on the host machine.

Example from Docker Compose:

```text
Check port 8080 on host.docker.internal.
```

## Docker Engine integration

`compose.yaml` mounts `/var/run/docker.sock` read-only so the demo can list running Docker containers through the Docker Engine API.

This is useful for a trusted local demo, but Docker socket access is security-sensitive. Use `compose.safe.yaml` when you do not want to expose the Docker socket to the application.
