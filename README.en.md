![Mimic Refactorer](docs/banner.png)

# Mimic Refactorer

>Mimic Refactorer is a workbench for microservice mimicry refactoring. With AI Agents as the execution engine, it drives an end-to-end refactoring pipeline.

[简体中文](README.md) | **English** [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

---

## Table of Contents

- [Introduction](#introduction)
- [Features](#features)
- [Architecture](#architecture)
- [Quick Start](#quick-start)
- [Deployment Guide](#deployment-guide)
- [Usage Guide](#usage-guide)
- [Configuration Guide](#configuration-guide)
- [FAQ](#faq)
- [License](#license)

---

## Introduction

Mimic Refactorer is an AI-Agent-powered workbench for microservice mimicry refactoring. It aims to provide unified, controllable tooling, covering the full workflow from project onboarding and pipeline orchestration to landing code changes, all in the browser. It currently supports the stateless refactoring pipeline, and will later support the heterogeneity refactoring pipeline.

---

## Features

1. End-to-end automated pipeline: analysis → test generation → refactoring → post-refactoring analysis, chained with one click, with pause, resume, stop and per-stage retry.
2. Reviewable work order mechanism: analysis produces an HTML report and JSON work orders; code changes are only landed after item-by-item review — human-AI collaboration with a controllable process.
3. Live interactive Agent terminal: compatible with multiple CLIs such as Claude, OpenCode, Qwen and Kimi, with project-level session management and configuration.
4. Online skill management: create, import, edit, enable and disable skills right in the browser.
5. Project management: import via local directory (symlink), Git clone or ZIP upload; project cards display Agent connection and pipeline status.
6. Source editor: view and edit source code online, with Git tracking.

---

## Architecture

![Project architecture](docs/architecture-en.png)

- `server/` — Node.js backend (Express + node-pty + WebSocket), entry `server/src/index.js`; `server/src/launcher.js` is the desktop process launcher (locates the portable data directory, probes a free port, then loads `index.js`).
- `web/` — React + Vite frontend; the build output `web/dist` is served directly by the backend, so no separate static server is needed.
- `skills/`, `agents/` — AI Agent skill definitions and default configuration templates.
- `deploy/` — single-file Kubernetes deployment manifest;
- `workspace/`, `.pipelines/`, `.local-config.json` — data generated at runtime (imported projects, pipeline state, local configuration).

---

## Quick Start

### Prerequisites

- **Node.js** ≥ 22 (`@anthropic-ai/claude-code` requires Node.js 22+ since v2.1.198; the backend depends on `node-pty`, which needs build tools on first install on Windows; running under WSL or Linux/macOS is recommended)

### Install

```bash
# At the repository root
npm run install:all
```

This installs the dependencies for `server/` and `web/` separately; during the `server/` install the `claude` and `opencode` CLIs are also installed (native binaries are downloaded, which may be slow on some networks).

### Start (development)

Start the frontend and backend in two terminals:

```bash
# Start the backend (default port 5174)
npm run dev:server

# Start the frontend (Vite dev server)
npm run dev:web
```

After startup, visit `http://127.0.0.1:5175` (frontend; Vite proxies `/api` and `/ws` to port 5174) or `http://127.0.0.1:5174` (backend; serves the built frontend in production mode). In development both the frontend and backend bind to `127.0.0.1` by default. To reach Vite from a remote dev machine, use `npm run dev:web:host` (opens the dev server to the LAN); the backend MUST then have `AUTH_TOKEN` set (see [Access authentication](#access-authentication-required-for-remote-deployment) below). URLs below use `127.0.0.1` consistently: it is a definite IPv4 loopback address, whereas `localhost` resolves to IPv6 `::1` on some systems, which can fail to connect when the service listens on IPv4 only.

### Start (production)

```bash
npm run build:web       # Build the frontend → web/dist
npm run start:server    # Start the backend (production, default 5174)
```

When the backend (`server/src/index.js`) detects `web/dist`, it serves the frontend directly with `express.static` and falls back to `index.html` for non-`/api`, `/ws` requests (SPA); `/api` and `/ws` (WebSocket terminal) share the same origin and port. Visit `http://<host>:5174` — **configure nginx / reverse proxy / CORS as needed**.

---

## Deployment Guide

### Local deployment (systemd, autostart on boot)

No Docker required — run directly as a native Linux system service (production mode, frontend and backend on one port):

```bash
sudo ./deploy/service.sh install            # install and start, default 0.0.0.0:5174, enabled on boot
sudo ./deploy/service.sh install 5175       # custom port (second argument sets HOST)
./deploy/service.sh status | restart | logs # status / restart / logs
sudo ./deploy/service.sh uninstall          # stop, remove autostart and delete service.env
```

- No manual frontend build: on first install, if `web/dist` is missing, `npm run build:web` runs automatically.
- First install also generates a random `AUTH_TOKEN` (printed once and written to `deploy/service.env`); with the token set the service binds `0.0.0.0` for LAN access.
- `HOST`, `PORT`, `AUTH_TOKEN` and model credentials all live in `deploy/service.env` (mode 600, git-ignored); edit it and run `service.sh restart` to apply.
- Re-running `install` with no arguments keeps the env; with `PORT HOST` arguments only those two lines are overwritten, `AUTH_TOKEN` never changes.

### Docker deployment (recommended)

```bash
# AUTH_TOKEN is required; the container exits rather than listen on 0.0.0.0 without it
AUTH_TOKEN=<strong-random-token> docker compose up -d --build
```

- The image runs `npm run build:web` during the build to bundle the frontend artifacts into the backend container; open `http://<host>:8080` (the host port can be changed with the `PORT` env var).
- The container pins the bind address to `0.0.0.0` for port forwarding, so it refuses to start without `AUTH_TOKEN` (fail-closed; see [Access authentication](#access-authentication-required-for-remote-deployment) below); the token can be placed in `.env`.
- Prefer passing model credentials via environment variables (`ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` / `OPENAI_*`, settable in `.env` or the host environment); `.local-config.json` written in the "Settings" page lives inside the container and is lost when the container is rebuilt.
- `workspace/` (imported projects) and `.pipelines/` (pipeline state) are persisted in the named volume `app-data` (`/data` in the image).

### Access authentication (required for remote deployment)

This service's API drives real terminal sessions and reads/writes arbitrary files on the host, which is equivalent to shell-level access. Therefore:

- When `AUTH_TOKEN` is unset, the server runs in local single-user mode with no authentication and zero-config local development; as a safe default, the backend binds to `127.0.0.1` only, so other machines on the network cannot reach it — a forgotten token can never leave the service wide open.
- When deploying to a server reachable beyond localhost (mapped Docker port, K8s Service/Ingress, etc.), you MUST set `AUTH_TOKEN` to a strong random token: with the token set the backend automatically binds `0.0.0.0`; you can also set the bind address explicitly via the `HOST` environment variable (a non-loopback `HOST` without `AUTH_TOKEN` makes the process refuse to start):

```bash
# Generate a token (example)
openssl rand -hex 32

# Direct npm / Node deployment (production: the backend also serves web/dist)
npm run build:web
AUTH_TOKEN=<token> npm run start:server

# Remote access to Vite in development: start the backend with the token,
# then use the :host script to let Vite listen on all interfaces
AUTH_TOKEN=<token> npm run dev:server   # terminal 1
npm run dev:web:host                    # terminal 2 (Vite binds 0.0.0.0:5175)

# docker run
docker run -e AUTH_TOKEN=<token> -p 8080:5174 ...

# or docker compose: set AUTH_TOKEN in the host environment / .env, then start
AUTH_TOKEN=<token> docker compose up -d --build
```

With the token set the backend automatically binds `0.0.0.0`, so it is reachable at `http://<server-ip>:5174` (production mode) or `:5175` (Vite development mode).

Once enabled, the browser shows a login dialog on first visit; the token is stored in the browser's localStorage. REST requests send it via `Authorization: Bearer <token>`, while EventSource / WebSocket / download links use the `?token=<token>` query parameter because those browser APIs cannot set custom headers. `/api/health` (health probe) and `/api/auth-status` (used by the frontend to detect whether a login is needed) always remain public.

### Kubernetes single-file deployment

`deploy/k8s.yaml` is a single manifest that completes the deployment: PVC + Deployment + Service (Ingress is attached as a comment). Before applying, create the Secret holding the access token:

```bash
kubectl create secret generic mimic-refactorer-secret --from-literal=auth-token="$(openssl rand -hex 32)"
kubectl apply -f deploy/k8s.yaml
```

---

## Usage Guide

### Page views

The tabs at the top of the page form three core views: **Projects**, **Source**, **Pipeline**; the right side is a fixed AI Agent terminal sidebar.

#### Projects Tab

- **Import project**: click "+ Import project" — three ways:
  - **Local directory**: enter a project name and local absolute path; the backend links it under `workspace/` via a symlink (the directory browser starts from `/` and can select the whole disk; to narrow it down, see `IMPORT_ALLOWED_ROOTS` in [Configuration Guide](#configuration-guide)).
  - **Git clone**: enter a repository URL and branch; the backend runs `git clone` asynchronously and the page shows live progress via SSE.
  - **ZIP upload**: upload a zipped project; the backend extracts it into `workspace/`.
- **Project cards**: show the project name, path, AI Agent connection state (connected / idle / disconnected) and current pipeline state; click a card to switch to that project's view.
- **Download / remove**: download a project ZIP backup; removing a symlinked project only removes the workspace link, while copies imported via Git/ZIP are deleted.

#### Pipeline Tab

`PipelineWorkbench` is the core workbench that drives AI Agents through the refactoring:

- **Refactoring types**: several built-in pipelines:
  - **Stateless refactoring** (enabled by default): analysis → test case generation → stateless refactoring → post-refactoring analysis.
  - **Heterogeneity refactoring** (not yet open): heterogeneity analysis → heterogeneity refactoring → refactoring verification.
- **Stage tracks**: each stage shows a status (not started / running / paused / awaiting review / passed / failed / blocked); click to see details.
- **Pipeline operations**: start / continue, pause, resume, stop / reset, and per-stage retry; non-blocking stages can auto-advance with "auto review".
- **Right-side AI Agent terminal**: an embedded xterm.js terminal shows the CLI output live; you can also send commands directly via the QuickInput at the bottom.
- **Reviewing refactoring work orders**: when the first stage of the stateless analysis enters "awaiting review", click that stage to open the details, view the analysis metrics (findings, risk distribution, keep / needs-refactoring counts) and the downloadable HTML report, and confirm each `verdict` (`keep` / `externalize` / `downscope` / `remove` / `rebuild`) and `action` item by item in the review editor; after all reviews are done, click "Finish review & continue" to advance to the next stage.

#### Source Tab

A built-in project file browser and lightweight code editor. Browsing state such as expanded directories, the current file and the view mode is saved automatically per project:

- **Directory tree**: the tree on the left is lazily loaded and supports expand / collapse / expand all / refresh; the panel width is resizable by dragging. Files and directories show Git status badges (modified / added / deleted / renamed / untracked, with directory status aggregated automatically), and the top shows the current branch together with its ahead / behind state relative to the remote.
- **Content and diff views**: switch between file content and Git diff; changed files open in diff view by default. The unified diff has dual line-number columns and reports added / removed line counts; Git changes are also marked in the editor's line-number gutter, and clicking a marker shows the corresponding added / removed lines.
- **Online editing**: based on CodeMirror 6, with multi-language syntax highlighting, editable / read-only mode switching, undo / redo, find & replace (Ctrl+F), comment toggling and word wrap. Ctrl+S saves and then refreshes the Git status; switching away from or closing a file with unsaved changes asks for confirmation.
- **File management**: right-click a file or directory to create a new file / directory, rename, delete (with confirmation), copy its absolute / relative path, or download a single file or a directory ZIP; right-clicking the empty area of the tree lets you download the whole project.
- **Pipeline integration**: clicking a `file:line-range` in an analysis finding opens the file and highlights the corresponding code lines; after selecting code in the editor, you can send it to the AI Agent session on the right via the context menu.

### Global settings

Click "⚙ Settings" in the top-right corner to open the settings dialog, which contains four tabs: **General**, **Models**, **Agents** and **Skills**.

#### General

- **Theme**: light / dark / follow system.
- **Language**: 简体中文 / English; the UI switches immediately after changing it.

#### Models

Configure the provider settings for the two families of Anthropic- and OpenAI-compatible APIs:

- **API key**: keys are stored only on the backend; the page only shows whether a key is configured and a masked preview.
- **Base URL and model ID**: fill in a custom endpoint and default model to connect to compatible gateways; items configured via environment variables show their source and cannot be overridden in the page.
- **Connectivity check**: test whether the configuration works before saving.

#### Agents

- Check the built-in CLIs (Claude, OpenCode, Kimi Code, Qwen Code) to enable / disable them; at least one must remain enabled. After saving, the Agent dropdown in the sidebar updates accordingly.
- The selectable range is controlled by backend environment variables: agents not allowed by the backend do not appear in the list; each agent is annotated with its preferred model provider.

#### Skills

The following skills are built in:
- [stateless](skills/stateless/SKILL.md) — stateless refactoring orchestrator, which invokes the following three sub-skills:
  - [stateless-analysis](skills/stateless-analysis/SKILL.md) — stateless analysis: probe the project, identify state points, generate an HTML report and JSON work orders.
  - [stateless-testgen](skills/stateless-testgen/SKILL.md) — test generation: generate verification test cases for refactored code.
  - [stateless-refactor](skills/stateless-refactor/SKILL.md) — stateless refactoring: land code changes according to the reviewed work orders.

All skills are automatically synced to each project's `.claude/skills/` directory on project import or backend startup. You can also use "Settings → Skills" in the page to:

- Enable / disable existing skills.
- Manually create, edit and delete custom skills (built-in skills cannot be deleted).
- Upload `.zip` or `.skill` files to parse and import skills automatically.

To add a new skill, besides creating a subdirectory under `skills/`, you also need to register the corresponding pipeline type and stage components in the frontend [pipelineRegistry.js](web/src/pipelineRegistry.js).

---

## Configuration Guide

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `5174` | Backend listen port |
| `HOST` | `127.0.0.1` without token, `0.0.0.0` with token | Backend bind address. A non-loopback value without `AUTH_TOKEN` makes the process refuse to start; loopback addresses (`127.0.0.1` / `localhost` / `::1`) are always allowed |
| `AUTH_TOKEN` | empty (no auth) | Shared access token. Empty means local single-user mode with no authentication and a loopback-only bind; once set, every `/api/*` request (including SSE) and every `/ws/*` connection must present it, and the bind defaults to `0.0.0.0`. Must be set whenever the service is reachable beyond localhost; see [Access authentication](#access-authentication-required-for-remote-deployment) |
| `WORKSPACE_ROOT` | `<repo>/workspace` | Parent directory of all imported projects; one subdirectory per project |
| `PIPELINE_STATE_ROOT` | `<repo>/pipeline-state` | Pipeline state persistence directory; stores running state per project / pipeline type |
| `IMPORT_ALLOWED_ROOTS` | — | Whitelist of local directories allowed for import, multiple paths separated by `;`; when unset, reads `import.allowedRoots` from `.local-config.json`; if still unset, defaults to `/` (the whole file system) |
| `CLAUDE_CMD` | `claude` | Command to start the Claude CLI (defaults to `server/node_modules/.bin/claude`; can be overridden with any absolute path) |
| `OPENCODE_CMD` | `opencode --auto` | Command to start the OpenCode CLI (defaults to `server/node_modules/.bin/opencode`; can be overridden with any absolute path) |
| `QWEN_CMD` | `qwen --yolo` | Command to start the Qwen Code CLI (defaults to `server/node_modules/.bin/qwen`; can be overridden with any absolute path) |
| `KIMI_CMD` | `kimi --auto` | Command to start the Kimi Code CLI (defaults to `server/node_modules/.bin/kimi`; can be overridden with any absolute path) |
| `DEFAULT_AGENT` | `claude` | Default agent for newly imported projects / new sessions (`claude` / `opencode` / `qwen` / `kimi`) |
| `ENABLE_CLAUDE` / `ENABLE_OPENCODE` / `ENABLE_QWEN` / `ENABLE_KIMI` | enabled | Per-agent enable switch (authoritative). Set to `0` / `false` / `no` / `off` to disable. |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / `ANTHROPIC_MODEL` | — | Anthropic model configuration; can also be persisted to `.local-config.json` via "Settings → Models" in the page |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | — | OpenAI model configuration; can also be persisted to `.local-config.json` via "Settings → Models" in the page |

### Other conventions

- Project names are normalized: only `[a-zA-Z0-9._-]` is kept, all other characters are replaced with `_`, up to 100 characters.
- On backend startup, each skill in `skills/` is auto-symlinked (or copied on failure) into every imported project's `.claude/skills/` directory, so commands like `/stateless-analysis` are available inside the AI Agent.

---

## FAQ

**Q: The terminal shows `claude: command not found`?**
A: Normally after `npm run install:all`, `server/node_modules/.bin/claude` exists and the backend prepends it to `PATH` on startup. If it's still not found, check that the `server/` dependencies were installed successfully; you can also specify an absolute path with `CLAUDE_CMD=/absolute/path/to/claude npm run dev:server`. The same applies to OpenCode, overridable with `OPENCODE_CMD`.

**Q: `node-pty` fails to compile on Windows?**
A: Run the backend under WSL2 / Linux / macOS instead; if you insist on native Windows, install `windows-build-tools` or a matching version of MSVC + Python.

**Q: Can I update only one artifact of an analysis result?**
A: No. The SKILL explicitly requires the HTML and JSON to be produced together, and the `where.file:line-range` entries correspond one-to-one. Updating only one of them breaks the "human review → refactoring LLM execution" chain.

**Q: Can I place projects under `workspace/` manually?**
A: Yes, but importing through the page is recommended so skill linking is done automatically. Manually placed projects also appear in the dropdown, but without `.claude/skills/` you need to link or copy them yourself.

---

## License

The project's own source code is licensed under the [MIT License](LICENSE),
Copyright (c) 2026 Purple Mountain Laboratories.

The four Agent CLIs used at runtime (Claude, OpenCode, Kimi Code,
Qwen Code) are not part of this project and are covered by their own
licenses; see [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES):

- They are declared as optionalDependencies of the server package and are
  NOT redistributed in the default Docker image or in the desktop packages.
- @anthropic-ai/claude-code is proprietary (not open source) and governed
  by Anthropic's commercial terms; install and use it only if you are
  properly licensed. opencode-ai and @moonshot-ai/kimi-code are MIT, and
  @qwen-code/qwen-code is Apache-2.0.
- The server and UI start normally without any CLI installed; starting a
  session for an Agent whose CLI is missing simply reports that it is not
  installed.

Ways to obtain the CLIs:

- Docker: the default image (the `app` target) contains no CLI. If you have
  confirmed that you hold valid licenses for all four CLIs, build the `app-full`
  target (`docker build --target app-full`) to bundle them into the image.
- Local / runtime: install the CLI(s) you are licensed to use yourself with
  `npm i -g`, or put the executables on PATH; you can also point
  `CLAUDE_CMD`, `OPENCODE_CMD`, `KIMI_CMD` and `QWEN_CMD` to custom command
  paths.
- For local development that needs the optional dependencies, run a plain
  `npm install` in the server directory (without `--omit=optional`).

Trademark notice: Claude / Anthropic, OpenCode, Kimi / Moonshot AI and
Qwen / Alibaba names, marks and the logos under web/public/agents/ belong
to their respective owners and are trademarks or registered trademarks of
those owners; they are used here solely to refer to the corresponding
products. This project is not affiliated with, endorsed by, or sponsored
by any of these companies.
