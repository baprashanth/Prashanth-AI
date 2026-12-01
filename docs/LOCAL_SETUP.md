# Local Setup

## Prerequisites

- Python 3.11 or newer
- `uv` recommended
- Internet connection
- An Anthropic API key (Claude Haiku) and/or a GitHub Copilot token and URL
- Current Chrome or Edge
- Microphone
- Headphones recommended

## 1. Configure the environment

Create `.env` in the project root using the template in the README section
"Configure the application", then set at least one model:

```env
# Claude Haiku
ANTHROPIC_API_KEY=your_actual_key

# GitHub Copilot
COPILOT_API_URL=https://api.githubcopilot.com
COPILOT_TOKEN=your_actual_token
```

Do not commit `.env`.

## 2. Run with `uv`

Install the locked dependencies:

```bash
uv sync --frozen
```

Start the application:

```bash
uv run uvicorn app.server:app --host 0.0.0.0 --port 8000
```

Or use:

```bash
./run-local.sh
```

On PowerShell:

```powershell
.\run-local.ps1
```

## 3. Open the UI

Open:

```text
http://localhost:8000
```

Health endpoint:

```text
http://localhost:8000/api/health
```

For the optional Windows capture-protected desktop window, see
[Windows screen-sharing privacy](../README.md#windows-screen-sharing-privacy).
The normal browser window is not protected from full-screen sharing.

## 4. Demo prompts

Try:

```text
What's my CPU usage?
Check memory usage.
Check disk space.
Check localhost port 8080.
Explain CrashLoopBackOff.
Explain why a Jenkins pipeline might fail during Maven build.
Show running Docker containers.
```

Docker container listing works natively only when `/var/run/docker.sock` is available to the process, typically on Linux/WSL. On native Windows, use the Docker Compose path instead.
