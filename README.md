<p align="center">
  <img src="client/src/assets/athena-lockup.png" alt="ATHENA" width="360" />
</p>

<p align="center">
  <strong>ATHENA Fork · Local command room for AI coding agents.</strong>
</p>

<p align="center">
  <a href="https://github.com/luckeyfaraday/Athena">
    <img alt="Upstream Athena" src="https://img.shields.io/badge/upstream-Athena-0f1c16?logo=github" />
  </a>
  <img alt="ATHENA Fork 1.3.0" src="https://img.shields.io/badge/fork-1.3.0-d9c48a" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20%7C%20macOS-2e5a46" />
  <img alt="Frontend" src="https://img.shields.io/badge/frontend-Electron%20%2B%20React-68c4ff?logo=electron" />
  <img alt="Backend" src="https://img.shields.io/badge/backend-FastAPI-009688?logo=fastapi" />
  <img alt="MCP" src="https://img.shields.io/badge/MCP-Hermes%20bridge-8b5cf6" />
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>
  ·
  <a href="#core-features">Features</a>
  ·
  <a href="#connecting-hermes">Connecting Hermes</a>
  ·
  <a href="#hermes-mcp-bridge">MCP Bridge</a>
  ·
  <a href="#testing">Testing</a>
</p>

# ATHENA Fork

ATHENA Fork is a local desktop workspace for running AI coding agents side by side. It gives developers one Electron app for launching Codex, OpenCode, Claude Code, Grok, Gemini, Hermes, and shell sessions in embedded terminals, resuming native session history, and letting Hermes drive the workspace over MCP.

This fork builds on [Athena 0.5.2](https://github.com/luckeyfaraday/Athena/tree/v0.5.2). It has a separate desktop profile and uses manual updates. The fork can run alongside the original app.

## What's new in 1.3.0

- **Agent panels.** See the first task, the last completed turn and the current activity at a glance. Custom names take priority. Gemini keeps the visible reply when you maximize or restore its pane.
- **Session recovery.** Keep saved panels beyond the previous limit of 40, restore agents when switching projects quickly and preserve the last valid profile if a write fails.
- **[Orchestrator](client/ORCHESTRATOR.md).** Queue workers when memory is low, keep legacy replies separate and publish tasks atomically on Windows. Recheck stops and replies before sending work and refresh evidence before a handover.
- **Chat, voice and agent control.** Refresh rewritten conversation histories, handle more Windows project paths, recognize existing voice installations and report which agents launched if a batch fails.
- **Windows releases.** After the checks pass on the release commit, GitHub Actions verifies the installer and prepares a draft with its SHA-256 checksum.

<p align="center">
  <img src="athenafocusmode.png" alt="Athena Command Room showing live agent panes in focus mode" />
</p>

## Demo

The original Athena demo shows the shared workspace. See the [Orchestrator guide](client/ORCHESTRATOR.md) for the controls added in this fork.

https://github.com/user-attachments/assets/70724e3c-f2c4-4e16-8dee-ab00e47a3485

## What Athena Solves

AI coding tools often run as isolated terminals, each in its own window. Athena puts them in one local command room:

- Start shell, Hermes, Codex, OpenCode, Claude, Grok, and Gemini sessions from one UI, singly or as a four-pane grid.
- Resume native agent sessions already stored on disk.
- Keep one tab per project workspace, with attention badges when a background workspace needs you.
- Let Hermes use MCP tools to inspect sessions, message panes, and spawn visible Athena terminals.

## Quick Facts

| Area | Details |
|---|---|
| App type | Local desktop app for AI coding agent orchestration |
| Frontend | Electron, React, Vite, TypeScript |
| Terminal stack | `node-pty` + `xterm.js` (WebGL renderer when GPU acceleration is available) |
| Backend | FastAPI Python service launched by Electron |
| Agent support | Codex, OpenCode, Claude Code, Grok, Gemini, Hermes, shell |
| MCP support | `mcp_server/` exposes Athena tools to Hermes |
| Primary workflow | Launch or resume agents in the Command Room, tune the app in Settings |

## Core Features

### Command Room

- When ATHENA starts, **Restore all** reopens the agents that were running when you last closed the app, one project at a time. **Not now** keeps them saved for when you open each project. Shells and older saved panes stay out of the startup batch. If a folder or conversation is unavailable, you can retry it from its project.
- **Settings → Workspace → Resume restore** lifts a safety pause without clearing saved panels. Closing an agent explicitly or choosing **Forget** removes its saved panel. Native conversations remain in the provider's history.
- Use [Orchestrator mode](client/ORCHESTRATOR.md) on a Codex, Claude or Gemini pane to delegate tasks, inspect questions, pause dispatch and review evidence in the project board.
- Launch embedded shell, Hermes, Codex, OpenCode, Claude, Grok, and Gemini panes. Gemini runs Google's Antigravity CLI (`agy`) with the model it is set to use.
- Launch four-pane grids for parallel work; drag panes to reorder, resize, minimize, or maximize them (double-click a pane's title bar to maximize it).
- Drag across text in a terminal pane, including Codex, to select part of a line or several lines. On Windows, press **Ctrl+C** or right-click and choose **Copy**, then press **Ctrl+V** to paste. With nothing selected, **Ctrl+C** still sends an interrupt to the program.
- Closing a running pane asks for a second click, so an agent is never killed by a stray click.
- Panes always fill the window edge to edge, under the workspace tabs and a slim toolbar.
- The Sessions tab lists native Codex, OpenCode, Claude Code, Gemini, and Hermes sessions for the active workspace, with search, provider filters, and Resume, Rename, Focus, and Hide actions.
- Chat view reads native user and assistant messages for Codex, Claude Code, OpenCode, Grok, and Hermes, with terminal output as a fallback. Replies retain Markdown, code blocks, and short answers. Use the pane's **Terminal** button for approvals, menus, and live tool output, then **Back to chat** to continue with your draft intact. Gemini panes stay in the terminal view.

### Account Overview

- The title bar has one gauge control per provider (Claude, Codex). Each signed-in account is a ring: the outer ring is the window closest to its cap (its percentage is shown beside it), the inner ring the other open window. An amber dot marks numbers that are stale or rate limited, a red dot an account that cannot be read (for example an expired sign-in); hover for a one-line summary per account. Click for the plan, account, every quota window with its reset countdown, and a manual refresh.
- Every signed-in account is shown separately, so several accounts can be watched side by side (config homes signed into the same account are merged). See [Subscription Usage](#subscription-usage).

### Command Palette and Shortcuts

Press **Ctrl+Shift+P** (**⌘⇧P** on macOS) for the command palette: launch any agent or grid, switch workspaces, jump to a pane, resume a native session, change theme (highlighting a theme previews it live), adjust density and terminal text, or open any Settings section. Recently used commands appear first.

| Shortcut | Action |
|---|---|
| Ctrl+Shift+P | Command palette |
| Ctrl+, | Settings |
| Ctrl+Shift+T | New shell |
| Ctrl+Shift+N | Launch an agent (opens the palette on the launch commands) |
| Ctrl+Shift+S | Switch Terminals / Sessions |
| Ctrl+Shift+M | Switch agent panes between terminal and chat view |
| Ctrl+Tab / Ctrl+Shift+Tab | Next / previous workspace |
| Ctrl+1 … Ctrl+9 | Go to workspace 1–9 |

On macOS, Ctrl becomes ⌘ except for Ctrl+Tab. App shortcuts avoid the bare Ctrl+letter keys that shells and agent TUIs use, so Ctrl+R, Ctrl+K, Ctrl+T and the rest still reach the terminal.

### Themes

Thirteen themes, each with its own 16-color terminal palette, plus **Match system**, which follows your OS light/dark setting:

| Dark | Light |
|---|---|
| Classic, Nightfall, Fjord, Dusk, Ember, Neon, Solstice, Monolith, Press, Mono Dark, High Contrast | Daylight, Mono Light |

Themes are sets of design tokens (`client/src/styles/themes.css`), so switching is instant and every text/background pair is checked against WCAG contrast in `tests/themes.test.mjs`. Settings > Appearance shows a live preview of each theme and also sets density (compact, default, comfortable) and the terminal font and size. Fonts ship with the app, so Athena makes no network requests for them and looks the same offline.

### Settings

- Appearance: theme gallery, density, interface mode (terminal or chat), terminal font and size.
- Workspace, notifications, and terminal restore.
- Agents: detected agent CLIs with Install and Update, Hermes status and install, and the MCP bridge connect helper.
- System: graphics mode (auto, safe, accelerated), and backend and Electron control status.
- Diagnostics for terminal throughput, event-loop lag, and agent processes, and a keyboard shortcut reference.

### Hermes MCP Integration

- Expose Athena health, Hermes memory, native sessions, transcripts, and terminal spawning through MCP.
- Let Hermes spawn visible Athena terminals through Electron control.
- Let Hermes read native agent session summaries.
- Keep Hermes as the owner of long-term memory.

## Repository Layout

```text
backend/                 FastAPI backend: Hermes status/ask, memory, native sessions, adapter detection
backend/usage/           Provider account discovery and usage monitoring
backend/voice/           Windows dictation worker and model management
client/                  Electron + React desktop client
client/electron/         Electron main-process services and IPC handlers
client/src/              React UI and browser-side API wrappers
client/ORCHESTRATOR.md   Dispatch, review, recovery and protocol examples
mcp_server/              MCP bridge so Hermes can control Athena
scripts/                 Build and verification helpers
tests/                   Backend, MCP, native session, and adapter tests
```

## Requirements

- Node.js 22 with native TypeScript support (tested with 22.22.0) and npm
- Python 3.11+ recommended
- `pip`
- Optional agent CLIs:
  - `codex`
  - `opencode`
  - `claude`
  - `grok`
  - `agy` (Gemini, Google's Antigravity CLI)
  - `hermes`
- Optional Hermes Agent install for real shared memory integration

The desktop app can open without every agent CLI installed. Missing agents are marked "not installed" in the **New** menu; starting one asks whether to install it, runs the install in a terminal you can watch, and launches the agent when it finishes. **Settings > Coding agents** shows where each CLI was found and has Install and Update buttons.

Athena always runs the machine-wide install of each agent: the same `claude`, `codex` or `opencode` your other terminals find on `PATH` (for npm CLIs, npm's global prefix, `npm prefix -g`). Updating an agent inside Athena, from the agent's own update prompt, or from any other terminal updates the same copy. Earlier versions kept private copies in `~/.npm-global` and ran those instead; if any are left, Settings offers to remove them.

## Quick Start

Clone this fork from the **Code** menu on GitHub. Start in the repository root. To work on the latest changes, switch to `develop` before installing dependencies. For a specific release, stay on its commit.

Development uses its own profile in `~/.context-workspace-dev/`. The installed fork keeps its state in `~/.athena-fork/`. Use a separate test folder for Orchestrator work because each project has its own mailbox.

### Windows PowerShell

```powershell
python -m venv .venv
$env:CONTEXT_WORKSPACE_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
& $env:CONTEXT_WORKSPACE_PYTHON -m pip install -r backend/requirements.txt -r mcp_server/requirements.txt
Set-Location client
npm.cmd ci
npm.cmd run dev
```

### Linux and macOS

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r backend/requirements.txt -r mcp_server/requirements.txt
export CONTEXT_WORKSPACE_PYTHON="$PWD/.venv/bin/python"
cd client
npm ci
npm run dev
```

Packaged builds include their own backend. Setting `CONTEXT_WORKSPACE_PYTHON` overrides it for that process. Keep this variable local to the development shell.

## Running The Desktop App

From `client/`:

```bash
npm run dev
```

This command:

1. Builds the Electron TypeScript entry points.
2. Starts Vite on `127.0.0.1`.
3. Launches Electron.
4. Electron starts the FastAPI backend on a free localhost port.

For a production build:

```bash
cd client
npm run build
```

To build an AppImage on Linux:

```bash
python3 -m pip install -r backend/requirements-build.txt
cd client
npm run dist
```

`npm run dist` builds and smoke-tests the bundled backend before packaging the
desktop artifact. The same process runs natively for the Windows and macOS
release jobs.

To launch a previously built Electron app:

```bash
cd client
npm start
```

## Running The Backend Directly

From the repository root:

```bash
python3 -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

Useful endpoints:

```text
GET  /health
GET  /hermes/status
POST /hermes/ask
GET  /memory/hermes?q=<query>
GET  /memory/recent?limit=10
POST /memory/store
POST /memory/delete
GET  /agents/adapters
GET  /agents/sessions
GET  /agents/sessions/{provider}/{session_id}/transcript
GET  /usage/accounts
POST /usage/refresh
```

## Testing

Activate the virtual environment from [Quick Start](#quick-start) in the repository root. Use `.\.venv\Scripts\Activate.ps1` in Windows PowerShell or `source .venv/bin/activate` in a POSIX shell. Install client dependencies first. The regression command runs Python and client tests.

```bash
python -m pip install -r backend/requirements-build.txt pytest httpx
python -m pytest
python scripts/run_regression_checks.py
```

Run the client unit suites and build checks:

```bash
cd client
npm run test:chat
npx playwright install chromium
npm run test:chat-ui
npm run test:electron
npm run test:regression
npm run build
```

The regression command checks both the backend and client test directories. It covers terminal layout, output acknowledgements, bounded logs and session scanning. The tests use simulated agents.

The [GitHub checks](.github/workflows/pr-checks.yml) run on pull requests and pushes to `main`. Add a regression case for changes to terminal streaming, restore, graphics, process launch, session discovery or pane layout.

For a release, check the [Orchestrator recovery cases](client/ORCHESTRATOR.md#recovery-and-compatibility) and the [terminal regression tests](client/tests/browser/terminal.spec.ts).

### Preparing a Windows release

Collect changes on `develop`. Start a release branch there once the changes are ready. From the repository root, with the full history and tags available, run the following command with Python 3.11 or newer.

```bash
python .github/release.py prepare minor
```

Choose `patch` for fixes, `minor` for compatible features, or `major` for breaking changes. The command updates the client manifest, lockfile, badge and release notes. It drafts the notes from commit subjects since the last version. The first run uses the [shipped 1.2.0 commit](https://github.com/JJPuertas/Athena/commit/c75559caf7c31f7c25f545f9abc9fb3b9ca031ed) as its starting point. Review the bullets above, commit the three files and merge the release through `develop` into `main`.

The initial workflow-only setup runs the tests without releasing 1.2.0 again. After setup, a pull request to `main` checks that the version increased and the files agree. On a push to `main`, [the workflow](.github/workflows/release.yml) waits for that check and the Ubuntu and Windows tests. It builds the Windows x64 installer from the exact commit, verifies all three version strings, creates the public `vX.Y.Z` tag and attaches the unsigned installer and its SHA-256 file to a **draft** on GitHub Releases. A failed check stops the release. A direct push has already updated the branch when those checks run.

Review the draft and check the downloaded installer before publishing. Compare the output of `Get-FileHash -Algorithm SHA256` for the installer with the attached checksum. Publishing and installation both require a separate manual decision. Back up the profile and active sessions before installing.

If delivery was interrupted, rerun the failed job for that commit. It keeps matching uploads and stops on a conflicting tag, changed bytes or a public release. The manual **Release builds** workflow still builds Windows, Linux and macOS packages as downloadable workflow artifacts. It creates no tag or release.

## How Agent Sessions Work

Athena's primary workflow is embedded, interactive agent sessions. The Electron main process launches terminal panes for shell, Hermes, Codex, OpenCode, Claude, Grok, and Gemini. The React UI renders those panes with `xterm.js`.

Fresh agent panes start clean. Athena only writes a short launch prompt (routing
tips for asking Hermes and messaging other panes, plus an optional task) when a
task or curated context is supplied, for example by Hermes through MCP. Athena
does not write any files into your project directory.

Athena also discovers native provider sessions already on disk, so previous Codex, OpenCode, Claude Code, Gemini, and Hermes work can be resumed from the Sessions tab. Discovery runs off the main thread, only for the active workspace, and only while the Sessions tab is open.

## Subscription Usage

The backend reads the real subscription quotas of the CLIs you are already
signed into. It never asks for a token and never signs in, refreshes, or
switches accounts. The CLIs own their logins.

| Provider | Source | Windows |
|---|---|---|
| Claude | The OAuth login Claude Code saved in `<config dir>/.credentials.json`, sent only to Anthropic's usage endpoint | Session (5-hour), Weekly, and any model-scoped weekly limits |
| Codex | A short-lived `codex app-server` per `CODEX_HOME` (`account/rateLimits/read`) | Session, Weekly, and any extra limit buckets |

Config homes are discovered, not configured: `CLAUDE_CONFIG_DIR` or `~/.claude`,
profiles registered with claude-account-switcher, and `~/.claude-accounts/*`;
`CODEX_HOME` or `~/.codex`, and `~/.codex-accounts/*`. Add other homes with
`CONTEXT_WORKSPACE_USAGE_CLAUDE_HOMES` / `CONTEXT_WORKSPACE_USAGE_CODEX_HOMES`
(`os.pathsep`-separated).

Records are keyed by provider plus a hash of the account's stable identity, not
by folder. Homes signed into one account share a record, a home that signs into
another account starts a fresh one, and an account signed out everywhere drops
its cached numbers. A probe whose home changed accounts mid-flight is discarded.

`GET /usage/accounts` only reads the cache and schedules due probes in the
background, so the desktop app and any other client share one
set of upstream calls: at most one per account per
`CONTEXT_WORKSPACE_USAGE_REFRESH_SECONDS` (default 300, minimum 60).
`POST /usage/refresh` (optional `provider` or `account_key`) forces a
deduplicated re-read and waits up to 12 seconds. Failures back off, a 429 honors
`Retry-After`, and a rejected or expired login is not retried until the CLI
rewrites its credentials. Responses carry display fields only (email, plan,
profile label, `~`-relative path), never tokens. A window whose reset time
has passed is dropped rather than shown. Numbers that are not from a fresh
reading are marked `stale`, and unknown quota is omitted, never shown as 0%.

A Codex probe would make Codex refresh a login that is due, and a refresh
rotates the saved credentials, so `codex app-server` is only started while
Codex itself would not refresh: the same rule Codex uses, which looks at the
access token's expiry. Outside that, the meter shows the last limits Codex
wrote to its own session logs (`<CODEX_HOME>/sessions/**/rollout-*.jsonl`),
marked `stale` with the time they were recorded.

These are provider-reported limits. Local transcript token counts are a
separate thing and are not mixed in. Claude Code on macOS keeps its login in the
Keychain, which this does not read.

## Embedded Terminals

The Electron main process manages embedded terminals through `node-pty`. The React UI renders them with `xterm.js`.

Mounted terminal views use a bounded, sequence-aware stream. Output is sent
only to subscribed visible views, retained until xterm's write callback
acknowledges it, and replayed from an atomic snapshot after a remount. If a
consumer falls behind its bounded budget, Athena sends an explicit reset and
truncation marker instead of silently joining incompatible VT fragments.
Collapsed, maximized-away, and off-workspace panes keep their PTY alive without
receiving raw renderer IPC.

The `New` menu can launch:

- Shell
- Hermes
- Codex
- Codex Grid
- OpenCode
- OpenCode Grid
- Claude
- Claude Grid

Every agent launch starts **Clean** unless a task or curated context is
supplied. Agent panes receive a generated Athena prompt path only for task or
curated launches. Clean launches receive no prompt path.

Panes still open when Athena quits are saved and come back, resuming their
conversations, when their project is opened again. A saved pane is only dropped
when the user closes it or it ends on its own. If a project's folder is not
there when it is opened (a drive that is not plugged in, a folder that moved),
its saved panes stay saved and a dialog lists them. While it is open, Athena
looks for the folder every few seconds and brings the panes back as soon as it
is there. **Retry** checks again at once, **Cancel** keeps them for the next
time, and **Forget** drops them. The same dialog reports panes that could not
start or whose conversation no longer exists. A pane whose folder disappears
while it runs, and that ends because of it, stays saved too.

## Voice Dictation

Voice dictation is available on Windows only. Click the crossed-out
microphone in a Claude, Codex or Gemini pane to dictate in Spanish. The mic
always starts muted. On first use, Athena asks before downloading the speech
model and NVIDIA libraries (about 3.6 GB to download, 3.9 GB on disk). You can
resume an interrupted download. Once it's complete, click the mic again to
start. Whisper large-v3 runs locally. Audio stays on the computer.
Without a compatible NVIDIA GPU, transcription runs more slowly on the CPU and
there is no live preview.

The box below the terminal shows the words being heard in grey and the
editable draft in normal text. Click the mic to stop and keep the last words.
Press **Enter** or click **Send** to send the draft to the agent. Athena waits
for the last words before sending. **Shift+Enter** adds a line. **Esc** in the
box mutes the mic and hides the box, keeping the draft. A dot marks a hidden
draft. Use **Clear** to discard it after stopping. If the agent is waiting for
an answer, Athena holds the send and keeps the draft. Check the terminal
before retrying in case the text has already been pasted.

In chat view, the preview appears above the message box and the final words
join the message you are editing. Only one pane listens at a time. Hiding it
or switching projects stops capture. Drafts are held in memory for the open
pane. **Settings → Dictation** lets you choose a microphone, add ordered
whole-word corrections, and check or remove downloaded components. The device
choice and corrections stay in local storage.

### Developing and testing dictation

Install `backend/requirements-voice.txt` in the Windows Python environment used
for speech. Set `CONTEXT_WORKSPACE_VOICE_PYTHON` to that interpreter if it
differs from the backend's. To reuse local files, set both
`ATHENA_VOICE_MODEL_DIR` (the large-v3 model folder) and
`ATHENA_VOICE_CUDA_DIR` (the folder containing the cuBLAS DLLs). Leave both
unset to test the normal download.

For isolated live tests, point `ATHENA_TEST_PROFILE_DIR` at an empty temporary
directory for state and Electron user data. `ATHENA_FAKE_AUDIO_WAV` selects a
local WAV as the microphone. The app still handles the microphone permission.
Unset it before testing a physical device. Run `verificar.sh` with the
Python, model and CUDA overrides above unset. Run the real-model checks
separately with the voice environment.

## Hermes Memory

The backend uses `HermesManager` and `HermesMemoryStore` to find Hermes status and read/write memory.

Memory query endpoint:

```text
GET /memory/hermes?q=<query>
```

The response is plain text so CLI agents can consume it easily with tools like `curl`.

## Agent Skills

The bundled [workspace skill](agent-skills/athena-context-workspace/SKILL.md) documents how supported agents can use Athena and route questions to Hermes. ATHENA Fork leaves existing agent skills untouched on startup. Agents can use a copy that is already installed.

### Asking Hermes

With the workspace skill active, an agent can route `ask hermes ...` through Athena in either of two ways.

1. If the Athena MCP tools are loaded, it calls
   `context_workspace_ask_hermes(workspace, question)`.
2. Otherwise, if `CONTEXT_WORKSPACE_BACKEND_URL` is set, it POSTs to
   `/hermes/ask` with `{ project_dir, question }`.

Both paths reach the local Athena backend, which runs Hermes once with the
project as context and returns the answer. Routing through the backend keeps
logging and project scoping consistent across agents.

## Connecting Hermes

"Connecting Hermes" is two independent steps. The **Settings → Hermes** card in
the desktop app shows the current state of both and provides actions where it
can.

1. **Install the Hermes Agent CLI.** When the in-app installer is supported
   (Linux and macOS with `bash` and `curl`), the Hermes card shows an **Install
   Hermes** button wired to `POST /hermes/install`. On native Windows, install
   the native Hermes build separately and make sure `hermes` is on your `PATH`.
   Athena resolves `HERMES_BIN` first, then PATH and known Hermes-managed
   virtual-environment locations. `HERMES_HOME` overrides `~/.hermes`.

   Athena's one-shot `/hermes/ask` endpoint uses the provider and model from
   the user's Hermes config by default. Operators can pin that path with
   `HERMES_ASK_PROVIDER` and `HERMES_ASK_MODEL`. One-shot processes and their
   retrying descendants are terminated when the request timeout expires.

2. **Point Hermes at the Athena MCP bridge.** So Hermes can call Athena's
   `context_workspace_*` tools, add the bridge block to your Hermes config
   (`~/.hermes/config.yaml`). The Hermes card has a **Connect Hermes to Athena**
   helper with a copyable snippet; the full setup (paths, tokens) is
   in [Hermes MCP Bridge](#hermes-mcp-bridge) below.

The coding-agent skills above and the Hermes bridge are complementary: the
skills let Codex/Claude/OpenCode *ask* Hermes through Athena, while the bridge
lets Hermes *drive* Athena (spawn terminals, read sessions, message panes).

## Hermes MCP Bridge

Athena includes an MCP server under `mcp_server/` so Hermes can call into the running desktop workspace.
Packaged desktop builds automatically launch this bridge from Athena's bundled
runtime for Codex, Claude, and OpenCode, so those agents do not
need Python or MCP dependencies installed on the host. The manual setup below
is only for a separately installed Hermes process that needs to drive Athena.

From the repository root, install the MCP server dependencies into the Python environment Hermes will use.

```bash
pip install -r mcp_server/requirements.txt
```

Add the bridge to `~/.hermes/config.yaml`. Replace the example paths with absolute paths for your checkout and profile.

```yaml
mcp_servers:
  context_workspace:
    command: "python"
    args:
      - "/home/you/Athena/mcp_server/server.py"
    timeout: 120
    connect_timeout: 30
    env:
      CONTEXT_WORKSPACE_BACKEND_STATE: "/home/you/.athena-fork/backend.json"
```

If Hermes uses its own virtual environment, set `command` to that interpreter:

```yaml
command: "/home/you/.hermes/hermes-agent/venv/bin/python3"
```

The installed fork writes its backend discovery file here. For a development build, set both `CONTEXT_WORKSPACE_BACKEND_STATE` and `CONTEXT_WORKSPACE_ELECTRON_CONTROL_STATE` to the corresponding files in `~/.context-workspace-dev/`.

```text
~/.athena-fork/backend.json
```

(On Windows: `C:\Users\you\.athena-fork\backend.json`.)

Start the Athena desktop app before starting Hermes so the backend state file exists. If you run the backend directly on a fixed port, you can use `CONTEXT_WORKSPACE_BACKEND_URL` instead:

```yaml
env:
  CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:8000"
```

**Windows notes:**

- Launch the backend as a module from the repo root: `python -m backend.launcher --host 127.0.0.1 --port 8000`. Running the file path directly (`python backend/launcher.py`) fails with `ModuleNotFoundError: No module named 'backend'`, because the repo root never lands on `sys.path`.
- When a system-wide proxy is active (Clash, v2rayN, etc.), `httpx` in the MCP bridge picks up the Windows system proxy and sends localhost traffic through it, producing `502 Bad Gateway` even though the backend is running. Exclude loopback via `NO_PROXY` in the bridge env:

```yaml
env:
  CONTEXT_WORKSPACE_BACKEND_URL: "http://127.0.0.1:8000"
  NO_PROXY: "127.0.0.1,localhost"
```

The bridge exposes tools for health checks, asking Hermes, Hermes memory reads/writes through the backend, native agent session discovery and transcript reads, visible embedded terminal spawning and input, and agent-to-agent messages between panes.

Visible terminal tools require the Electron app itself, not only the FastAPI backend. Electron writes control discovery state to:

```text
~/.athena-fork/electron-control.json
```

(On Windows: `C:\Users\you\.athena-fork\electron-control.json`.)

Set `CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL` only when you need to override this discovery file.

The Electron control server requires a per-launch secret token for every
endpoint except `/health`. The desktop app generates the token at startup and
writes it into `electron-control.json` (created with `0600` permissions). The
MCP bridge reads the token from that discovery file automatically and sends it
as a `Bearer` token, so no manual configuration is needed in the normal flow.
When you override discovery with `CONTEXT_WORKSPACE_ELECTRON_CONTROL_URL`, also
set `CONTEXT_WORKSPACE_ELECTRON_CONTROL_TOKEN` to the token from that file. The
token, loopback-only `Host` enforcement, and rejection of cross-origin requests
together prevent other local processes and malicious web pages from driving the
control server (process spawning, terminal input injection, buffer reads).

If the same projects live under different usernames on different machines (for
example `C:\Users\you\...` on Windows and `/home/you/...` on Linux), set
`CONTEXT_WORKSPACE_HOME_ALIASES` to the extra usernames (comma-separated, e.g.
`you,work-user`) so project-scoped memory matching recognizes both home paths.

Useful MCP tools:

```text
context_workspace_ask_hermes(project_dir, question, context?)
context_workspace_list_agent_sessions(project_dir, provider?, query?, limit?)
context_workspace_summarize_agent_sessions(project_dir, provider?, query?, limit?)
context_workspace_read_agent_session(provider, session_id, max_bytes?, tail?)
context_workspace_open_workspace(project_dir, select?)
context_workspace_spawn_agent(project_dir, task, agent_type?, context_mode?, context?, open_workspace?, model?)
context_workspace_spawn_terminal(project_dir, kind?, count?, title?, resume_session_id?, session_label?, open_workspace?)
context_workspace_list_live_terminals(project_dir?)
context_workspace_inject_terminal_input(target, text, ...)
context_workspace_send_message(to, text, project_dir?, from_terminal_id?, ...)
context_workspace_list_messages(...)
context_workspace_kill_terminal(target)
context_workspace_close_workspace(project_dir)
```

`context_mode` is one of `none` (clean launch), `task` (compact task prompt), or `curated` (task plus caller-selected background passed in `context`).

Use `context_workspace_spawn_agent` for user-requested Codex, OpenCode, or Claude work. It opens a visible Command Room PTY by default through Electron control, so Athena must be running. Set `open_workspace=true` when Hermes should add/select a project folder in Athena before spawning. Use `context_workspace_spawn_terminal` for lower-level terminal control such as shells, grids, Hermes panes, or explicit resumes.

Use `context_workspace_kill_terminal` to stop one live Athena PTY by terminal id or provider session id. Use `context_workspace_close_workspace` to close a workspace tab and stop its live embedded terminals.

If visible spawning fails with an Electron control error, check `~/.athena-fork/electron-control.json` and restart the Athena desktop app.

Athena owns these app-side tools. Hermes still owns its own config, `session_search`, and long-term memory writes.

## Use Cases

- Run several AI coding agents against one local project.
- Resume prior Codex, OpenCode, Claude Code, or Hermes work.
- Send the same prompt to a grid of agents and compare their output.
- Let Hermes control visible Athena terminals through MCP.

## Troubleshooting

### Backend does not start

Packaged releases use Athena's bundled backend. Check
`~/.athena-fork/backend.json` for the captured startup error. For local
development, verify that backend dependencies are installed and Electron is
using the expected Python:

```bash
export CONTEXT_WORKSPACE_PYTHON=/path/to/python
```

Then restart the desktop app.

### Agent command is unavailable

Start the agent from **New**, or open **Settings > Coding agents**: Athena offers to install a missing CLI and runs the install in a visible terminal. The commands it uses:

| Agent | Windows | macOS / Linux |
|---|---|---|
| Claude Code, Codex, OpenCode | `npm install -g @anthropic-ai/claude-code@latest` (`@openai/codex`, `opencode-ai`) | same |
| Grok | `irm https://x.ai/cli/install.ps1 \| iex` | `curl -fsSL https://x.ai/cli/install.sh \| bash` |
| Gemini (`agy`) | `winget install --id Google.AntigravityCLI -e` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` |
| Hermes | `iex (irm https://hermes-agent.nousresearch.com/install.ps1)` | `curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh \| bash` |

To install by hand, run the command in any terminal, then make sure the CLI is on `PATH` for the Electron process:

```bash
which codex
which opencode
which claude
which grok
which agy
which hermes
```

See the [Grok Build documentation](https://docs.x.ai/build/overview) and the [Antigravity CLI documentation](https://antigravity.google/docs/cli/overview). Gemini updates itself with `agy update`.

### Multiple Athena windows show stale UI

Quit all running Athena/AppImage instances before testing a newly built AppImage. Linux AppImages mount into `/tmp/.mount_ATHENA...`, so an older running instance can make it look like a rebuild did not change the UI.

### Athena is hot or slow on Linux

Open **Settings → Graphics** to inspect the active graphics mode. Athena keeps
hardware acceleration enabled on healthy Linux systems so terminal painting
does not overload the software compositor. A GPU-process crash or interrupted
accelerated launch quarantines the next launch into safe mode, preventing a
crash loop. The setting always requires a restart.

Environment overrides remain available for diagnosis:

```bash
CONTEXT_WORKSPACE_ENABLE_GPU=1 npm start
CONTEXT_WORKSPACE_SAFE_GRAPHICS=1 npm start
```

The explicit GPU override wins over quarantine and should only be used when you
can recover from a native graphics crash. Settings also shows terminal stream
subscribers, retries, resets, dropped/truncated characters, and event-loop lag.

### Embedded shell prints an `nvm` warning

If the app is launched through `npm run dev`, the embedded shell may inherit npm environment variables. With `nvm`, this can produce:

```text
nvm is not compatible with the "npm_config_prefix" environment variable
```

ATHENA Fork removes the inherited npm prefix before opening a terminal. If the warning persists, check your shell startup files for an explicit `npm_config_prefix` setting.

### Port conflicts

Electron asks the OS for a free backend port. Vite uses `127.0.0.1:5173` during development.

## Notes For Contributors

- Keep app state in `~/.athena-fork/` for the installed fork and `~/.context-workspace-dev/` for development. Enabling Orchestrator mode creates a project-local mailbox under `.athena/orchestrator/`.
- Do not overwrite user-owned `AGENTS.md`, `CLAUDE.md`, or tool configuration files without explicit opt-in.
- Keep Hermes memory as the durable source of shared context.
- Prefer adapter-specific behavior over assuming every agent CLI handles instructions the same way.
- Run `pytest` and `npm run build` before opening a PR.
