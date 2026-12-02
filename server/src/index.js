import express from "express";
import cors from "cors";
import multer from "multer";
import { WebSocketServer } from "ws";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { safeExtractZip } from "./zip.js";
import simpleGit from "simple-git";
import {
  computePipelineStatus,
  createPipelineManager,
  DEFAULT_TYPE,
  getAllPipelineOutputFiles,
  pipelineStageProgress,
  registerPipelineRoutes,
} from "./pipeline.js";
import {
  AGENTS,
  DEFAULT_AGENT,
  SKILLS_DIR,
  agentEnabledByDefault,
  configurableAgentIds,
  dispatchPipelinePrompt,
  enabledAgentIds,
  getAgentIdleMs,
  handleWsConnection,
  hasAnthropicConfig,
  hasOpenAIConfig,
  isAgentEnabled,
  sessions,
  setGlobalConfigGetter,
  setSessionDeps,
  signalAgent,
} from "./agent.js";
import {
  ensureSkillLinked,
  registerSkillRoutes,
  syncSkillsAcrossProjects,
} from "./skill.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Strip trailing occurrences of a single character with a linear scan.
// Regexes like /\/+$/ are flagged as ReDoS hotspots (S5852).
function trimTrailingChars(str, ch) {
  let end = str.length;
  while (end > 0 && str[end - 1] === ch) end -= 1;
  return str.slice(0, end);
}

// Prepend the server's local node_modules/.bin to PATH so PTY sessions can
// launch the bundled `claude` / `opencode` CLIs (installed as regular
// dependencies) without requiring a global npm install. Users can still
// override with CLAUDE_CMD / OPENCODE_CMD to point at any other binary.
const LOCAL_BIN = path.resolve(__dirname, "../node_modules/.bin");
process.env.PATH = `${LOCAL_BIN}${path.delimiter}${process.env.PATH || ""}`;

const PORT = Number(process.env.PORT || 5174);
// Directory that holds imported projects (each subdir = one project)
const WORKSPACE_ROOT =
  process.env.WORKSPACE_ROOT || path.resolve(__dirname, "../../workspace");
// Pipeline state must live outside imported projects so it is never exposed
// by the project artifact API or accidentally committed to user repositories.
// Layout: <PIPELINE_STATE_ROOT>/<type>/<project>/pipeline.json
const PIPELINE_STATE_ROOT =
  process.env.PIPELINE_STATE_ROOT ||
  path.resolve(path.dirname(WORKSPACE_ROOT), ".pipelines");

// Shared access token for remote deployments. When AUTH_TOKEN is unset the
// server runs in local single-user mode and no authentication is enforced,
// preserving the zero-config development experience. Once set, every /api/*
// request (including SSE) and every /ws/* connection must present the token,
// either via "Authorization: Bearer <token>" or a "?token=<token>" query
// parameter (the latter is required because browser EventSource / WebSocket
// APIs cannot set custom request headers). Never leave this unset when the
// service is reachable from outside localhost: the API drives real shell
// sessions and arbitrary file operations on the host.
const AUTH_TOKEN = process.env.AUTH_TOKEN || "";
// Public endpoints that stay reachable without a token: the liveness probe
// and the endpoint that tells the frontend whether a login prompt is needed.
const AUTH_PUBLIC_PATHS = new Set(["/api/health", "/api/auth-status"]);

// Bind host, fail-closed by default: local mode (no AUTH_TOKEN) only listens
// on loopback, so forgetting the token on a server can never expose shell
// access to the network. With a token the server binds all interfaces, which
// is also required for Docker/Kubernetes port forwarding. An explicit
// non-loopback HOST without AUTH_TOKEN is refused at startup.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host) || host.startsWith("127.");
}
const EXPLICIT_HOST = (process.env.HOST || "").trim();
const BIND_HOST = EXPLICIT_HOST || (AUTH_TOKEN ? "0.0.0.0" : "127.0.0.1");
if (EXPLICIT_HOST && !isLoopbackHost(EXPLICIT_HOST) && !AUTH_TOKEN) {
  console.error(
    `[stateless-refactorer] refusing to bind HOST=${EXPLICIT_HOST} without AUTH_TOKEN: ` +
      "a non-loopback bind would expose unauthenticated shell and file access. " +
      "Set AUTH_TOKEN, or use HOST=127.0.0.1 for local-only access."
  );
  process.exit(1);
}

function tokenProvided(provided) {
  if (!AUTH_TOKEN || typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(AUTH_TOKEN);
  // timingSafeEqual throws on length mismatch, so compare length first.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Extract the bearer/query token from an HTTP request.
function requestToken(req) {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  if (typeof req.query?.token === "string" && req.query.token) {
    return req.query.token;
  }
  return "";
}

fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
fs.mkdirSync(PIPELINE_STATE_ROOT, { recursive: true });

// Top-level directories that are runtime/management artifacts, never part of
// the user's source project. Shared by zip export (dropped from the archive)
// and git-status (kept out of git via .git/info/exclude, see
// ensureGitInfoExclude below) so the two always agree on one ignore list.
const ZIP_EXCLUDE_TOP_DIRS = new Set([
  ".stateless",
  ".heterogeneity",
  ".claude",
  ".qwen",
]);

// ---------- Global config (persisted under .pipelines) ----------
// Stores user-supplied secrets like the Anthropic API key so both the
// Claude Code CLI and OpenCode CLI can pick them up from the PTY env.
// Kept out of git via .gitignore; the file lives at
// <PIPELINE_STATE_ROOT>/.local-config.json so container volumes (e.g. /data)
// persist it across container recreation.
// Desktop builds: the launcher points CONFIG_FILE to the same dir as the executable (portable).
const CONFIG_FILE =
  process.env.CONFIG_FILE || path.join(PIPELINE_STATE_ROOT, ".local-config.json");

// Migrate the legacy location (<repo>/.local-config.json) once so existing
// settings survive the relocation. Desktop builds pin CONFIG_FILE explicitly
// and are unaffected.
const LEGACY_CONFIG_FILE = path.resolve(__dirname, "../../.local-config.json");
if (
  !process.env.CONFIG_FILE &&
  fs.existsSync(LEGACY_CONFIG_FILE) &&
  !fs.existsSync(CONFIG_FILE)
) {
  try {
    fs.renameSync(LEGACY_CONFIG_FILE, CONFIG_FILE);
    console.log("已迁移本地配置到 .pipelines/.local-config.json");
  } catch (e) {
    console.warn("failed to migrate .local-config.json:", e.message);
  }
}
let globalConfig = {};
// Let functions in agent.js read the latest global config (loadConfig replaces globalConfig wholesale).
setGlobalConfigGetter(() => globalConfig);
// On disk, .local-config.json uses a nested structure grouped by settings
// modal tab (models / agents), while the in-memory globalConfig stays flat
// to avoid rewriting every call site. loadConfig flattens the nested
// structure into memory while remaining compatible with the old flat
// format; saveConfig folds the flat globalConfig back into nested form.
function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {};
    const out = {};

    // New format: models.<provider>.<field> → <provider><Field>
    const models =
      raw.models && typeof raw.models === "object" ? raw.models : {};
    const providerMap = [
      // [nested provider name, flat prefix]
      ["anthropic", "anthropic"],
      ["openai", "openai"],
    ];
    for (const [provider, prefix] of providerMap) {
      const p = models[provider];
      if (!p || typeof p !== "object") continue;
      if (typeof p.apiKey === "string" && p.apiKey)
        out[`${prefix}ApiKey`] = p.apiKey;
      if (typeof p.baseUrl === "string" && p.baseUrl)
        out[`${prefix}BaseUrl`] = p.baseUrl;
      if (typeof p.model === "string" && p.model)
        out[`${prefix}Model`] = p.model;
    }
    // New format: agents.enabled → enabledAgents
    if (raw.agents && typeof raw.agents === "object") {
      if (Array.isArray(raw.agents.enabled)) {
        out.enabledAgents = raw.agents.enabled.slice();
      }
    }
    // New format: skills.disabled → disabledSkills
    // A disable-list (rather than an enable-list) handles the "a new skill was
    // added" case: all skills are enabled by default, only explicitly disabled ones are off.
    if (raw.skills && typeof raw.skills === "object") {
      if (Array.isArray(raw.skills.disabled)) {
        out.disabledSkills = raw.skills.disabled.slice();
      }
    }
    // New format: import.allowedRoots → importAllowedRoots
    // Limits which locations the "local path" directory browser can list.
    // Empty / unset means unrestricted (matching the original hand-written
    // path box); a persisted replacement for SRF_ALLOWED_ROOTS env var.
    if (raw.import && typeof raw.import === "object") {
      if (Array.isArray(raw.import.allowedRoots)) {
        out.importAllowedRoots = raw.import.allowedRoots
          .filter((s) => typeof s === "string" && s.trim())
          .map((s) => s.trim());
      }
    }

    // Backwards-compatible with the old flat format: only fall back when the nested keys weren't read.
    for (const k of [
      "anthropicApiKey",
      "anthropicBaseUrl",
      "anthropicModel",
      "openaiApiKey",
      "openaiBaseUrl",
      "openaiModel",
    ]) {
      if (out[k] === undefined && typeof raw[k] === "string" && raw[k]) {
        out[k] = raw[k];
      }
    }
    if (out.enabledAgents === undefined && Array.isArray(raw.enabledAgents)) {
      out.enabledAgents = raw.enabledAgents.slice();
    }

    globalConfig = out;
  } catch (e) {
    console.warn("failed to load config:", e.message);
    globalConfig = {};
  }
}
function saveConfig() {
  try {
    // Fold the flat globalConfig back into the nested structure; empty
    // provider / models / agents blocks are not written, keeping disk clean.
    const nested = {};

    const anthropic = {};
    if (globalConfig.anthropicApiKey)
      anthropic.apiKey = globalConfig.anthropicApiKey;
    if (globalConfig.anthropicBaseUrl)
      anthropic.baseUrl = globalConfig.anthropicBaseUrl;
    if (globalConfig.anthropicModel)
      anthropic.model = globalConfig.anthropicModel;

    const openai = {};
    if (globalConfig.openaiApiKey) openai.apiKey = globalConfig.openaiApiKey;
    if (globalConfig.openaiBaseUrl) openai.baseUrl = globalConfig.openaiBaseUrl;
    if (globalConfig.openaiModel) openai.model = globalConfig.openaiModel;

    const models = {};
    if (Object.keys(anthropic).length) models.anthropic = anthropic;
    if (Object.keys(openai).length) models.openai = openai;
    if (Object.keys(models).length) nested.models = models;

    const agents = {};
    if (
      Array.isArray(globalConfig.enabledAgents) &&
      globalConfig.enabledAgents.length > 0
    ) {
      agents.enabled = globalConfig.enabledAgents.slice();
    }
    if (Object.keys(agents).length) nested.agents = agents;

    const skills = {};
    if (
      Array.isArray(globalConfig.disabledSkills) &&
      globalConfig.disabledSkills.length > 0
    ) {
      skills.disabled = globalConfig.disabledSkills.slice();
    }
    if (Object.keys(skills).length) nested.skills = skills;

    const importCfg = {};
    if (
      Array.isArray(globalConfig.importAllowedRoots) &&
      globalConfig.importAllowedRoots.length > 0
    ) {
      importCfg.allowedRoots = globalConfig.importAllowedRoots.slice();
    }
    if (Object.keys(importCfg).length) nested.import = importCfg;

    fs.writeFileSync(CONFIG_FILE, JSON.stringify(nested, null, 2), "utf8");
  } catch (e) {
    console.warn("failed to save config:", e.message);
    throw e;
  }
}
loadConfig();

const app = express();
// CORS is disabled by default: production serves the SPA and /api from the
// same origin, and local development uses Vite's dev-server proxy. Set
// CORS_ORIGIN to a comma-separated origin allow-list only when the UI is
// hosted on a different origin (e.g. CORS_ORIGIN=https://app.example.com).
const corsOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
if (corsOrigins.length > 0) {
  app.use(
    cors({
      origin(origin, callback) {
        // Same-origin / non-browser requests (no Origin header) are allowed.
        if (!origin || corsOrigins.includes(origin)) return callback(null, true);
        return callback(new Error("origin not allowed by CORS_ORIGIN"));
      },
    })
  );
  // Turn rejected origins into a clean 403 instead of the default 500 page.
  app.use((err, _req, res, next) => {
    if (err && err.message === "origin not allowed by CORS_ORIGIN") {
      return res.status(403).json({ error: "origin not allowed" });
    }
    return next(err);
  });
}
// Cap JSON bodies to protect memory (S5693). File uploads go through multer,
// which has its own limit below.
app.use(express.json({ limit: "2mb" }));
// Return a JSON 413 (instead of Express's default HTML error page) when the
// body parser rejects an oversized/malformed request.
app.use((err, _req, res, next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ error: "request body too large" });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "invalid JSON body" });
  }
  return next(err);
});

// Tell the frontend whether a login prompt is required. This endpoint itself
// must stay public (see AUTH_PUBLIC_PATHS) so the page can decide before any
// token exists.
app.get("/api/auth-status", (_req, res) => {
  res.json({ authEnabled: Boolean(AUTH_TOKEN) });
});

// Gate every /api/* call (REST, uploads and SSE alike) behind AUTH_TOKEN.
// Registered before any business route so no endpoint is accidentally
// exposed. Static assets and the SPA shell stay public; only data APIs
// require authentication.
app.use((req, res, next) => {
  if (!AUTH_TOKEN) return next();
  if (!req.path.startsWith("/api/")) return next();
  if (AUTH_PUBLIC_PATHS.has(req.path)) return next();
  if (tokenProvided(requestToken(req))) return next();
  res
    .status(401)
    .json({ error: "unauthorized", authEnabled: true });
});

// Cap uploaded archive size (default 1 GiB) to prevent disk exhaustion
// (S5042 resource-consumption hotspot). Override with UPLOAD_LIMIT_MB.
const UPLOAD_LIMIT_BYTES =
  Number(process.env.UPLOAD_LIMIT_MB || 1024) * 1024 * 1024;
const upload = multer({
  dest: path.join(os.tmpdir(), "stateless-uploads"),
  limits: { fileSize: UPLOAD_LIMIT_BYTES },
});

// Multer errors (e.g. LIMIT_FILE_SIZE) are raised from middleware and skip the
// route handler's try/catch; translate them into a 413 JSON response.
function handleUploadError(err, _req, res, next) {
  if (err) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "file too large" });
    }
    return res.status(400).json({ error: err.message });
  }
  return next();
}

// ---------- helpers ----------
function safeProjectName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "project";
}


function projectPath(name) {
  const p = path.resolve(WORKSPACE_ROOT, safeProjectName(name));
  if (!p.startsWith(WORKSPACE_ROOT)) throw new Error("invalid project name");
  return p;
}

// Agent CLIs are optional runtime dependencies: the server starts and serves the
// UI without any of them installed, and a session only fails if the selected CLI
// is missing (the PTY startup script reports it). Detect presence here once per
// command so /api/agents can tell the frontend which CLIs are actually installed.
const binaryPresentCache = new Map();
function isBinaryOnPath(cmd) {
  // cmd may carry fixed args (e.g. "opencode --auto"); only probe the executable.
  const bin = String(cmd).trim().split(/\s+/)[0];
  if (!bin) return false;
  if (!binaryPresentCache.has(bin)) {
    binaryPresentCache.set(bin, binaryExistsOnPath(bin));
  }
  return binaryPresentCache.get(bin);
}

// Resolve an executable on PATH without spawning "where" / "command -v": those
// child-process lookups are flagged by S4036 because a spoofed binary earlier
// on PATH would actually be launched. Scanning PATH ourselves and only testing
// the execute bit performs detection without executing anything.
function binaryExistsOnPath(bin) {
  try {
    if (bin.includes("/") || (process.platform === "win32" && bin.includes("\\"))) {
      return isExecutableFile(bin);
    }
    const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    if (process.platform === "win32") {
      const exts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter(Boolean);
      return dirs.some((dir) => exts.some((ext) => fs.existsSync(path.join(dir, bin + ext))));
    }
    return dirs.some((dir) => isExecutableFile(path.join(dir, bin)));
  } catch {
    return false;
  }
}

function isExecutableFile(file) {
  try {
    // accessSync checks the effective-UID execute permission; isFile rejects
    // directories and non-regular entries that may also carry the x bit.
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Import-order metadata (sidecar JSON under PIPELINE_STATE_ROOT). Directory
// mtimes are unreliable for ordering: symlinked projects keep their source
// directory's mtime, so we stamp the real import time here instead.
const IMPORT_META_FILE = path.join(PIPELINE_STATE_ROOT, "import-metadata.json");
function readImportMeta() {
  try {
    return JSON.parse(fs.readFileSync(IMPORT_META_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}
function writeImportMeta(meta) {
  try {
    fs.mkdirSync(PIPELINE_STATE_ROOT, { recursive: true });
    fs.writeFileSync(IMPORT_META_FILE, JSON.stringify(meta, null, 2), "utf8");
  } catch {}
}
function recordImportedAt(name) {
  const meta = readImportMeta();
  meta[name] = Date.now();
  writeImportMeta(meta);
}
function forgetProjectFromMeta(name) {
  const meta = readImportMeta();
  if (name in meta) {
    delete meta[name];
    writeImportMeta(meta);
  }
}


// ---------- REST API ----------

app.get("/api/projects", async (req, res) => {
  const entries = await fsp.readdir(WORKSPACE_ROOT);
  const projects = [];
  // Import-order map ({project: epoch ms}); falls back to directory mtime
  // for projects imported before this metadata existed.
  const importMeta = readImportMeta();
  // Optional per-project pipeline type map from the client, so the project
  // list status matches the type currently selected on the pipeline workbench.
  let typeMap = {};
  if (req.query.types) {
    try {
      typeMap = JSON.parse(req.query.types);
      if (!typeMap || typeof typeMap !== "object") typeMap = {};
    } catch {
      typeMap = {};
    }
  }
  for (const name of entries) {
    const dir = path.join(WORKSPACE_ROOT, name);
    try {
      // Follow symlinks so that symlinked project roots are recognized as dirs
      const stat = await fsp.stat(dir);
      if (!stat.isDirectory()) continue;
      // Was this project imported by symlink (local path) or is it a
      // real on-disk copy (git clone / zip upload)? The remove flow
      // behaves very differently for the two, and the UI needs to
      // surface that in the confirm dialog.
      let linked = false;
      try {
        const lst = await fsp.lstat(dir);
        linked = lst.isSymbolicLink();
      } catch {}
      // Session state, if any:
      //   - "connected": at least one WebSocket client is attached
      //   - "idle":      PTY is alive but no clients (will be reaped soon)
      //   - "none":      no live PTY for this project
      // A project may have several sessions (one per agent). Pick the
      // "most active" one for the pill.
      let sessionState = "none";
      let sessionAgent;
      for (const [key, s] of sessions.entries()) {
        if (s.projectName !== name) continue;
        const st = s.clients.size > 0 ? "connected" : "idle";
        if (sessionState === "none" || (sessionState === "idle" && st === "connected")) {
          sessionState = st;
          sessionAgent = s.agent;
        }
      }
      const pipelineType = typeMap[name] || DEFAULT_TYPE;
      const pipelineStatus = computePipelineStatus(name, pipelineType, PIPELINE_STATE_ROOT);
      const pipelineProgress = pipelineStageProgress(name, pipelineType, PIPELINE_STATE_ROOT);
      projects.push({
        name,
        path: dir,
        mtime: stat.mtimeMs,
        linked,
        sessionState,
        sessionAgent,
        pipelineStatus,
        pipelineProgress,
      });
    } catch {
      // Dangling symlink or unreadable entry — skip silently
    }
  }
  // Order by real import time (newest first), falling back to mtime for
  // projects imported before this metadata existed.
  projects.sort((a, b) => {
    const ka = importMeta[a.name] || a.mtime;
    const kb = importMeta[b.name] || b.mtime;
    return kb - ka;
  });
  res.json({ projects });
});

// Import from a local absolute path (register only, do not copy)
app.post("/api/projects/local", async (req, res) => {
  try {
    const { name, path: srcPath } = req.body || {};
    if (!srcPath || !fs.existsSync(srcPath)) {
      return res.status(400).json({ error: "path does not exist" });
    }
    const projectName = safeProjectName(name || path.basename(srcPath));
    const target = projectPath(projectName);
    if (fs.existsSync(target)) {
      return res.status(409).json({ error: "project already exists" });
    }
    // Symlink to keep it lightweight; fallback to copy
    try {
      await fsp.symlink(srcPath, target, "dir");
    } catch {
      await fsp.cp(srcPath, target, { recursive: true });
    }
    await ensureSkillLinked(target);
    recordImportedAt(projectName);
    res.json({ name: projectName, path: target });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Clone a git repo into workspace
// -- Git clone as a background job with SSE progress + cancel --
// Job registry (in-memory). Each job:
//   { child, name, target, url, branch, logs:string[], status, exitCode }
const gitJobs = new Map();
let gitJobSeq = 0;

function pushJobLog(job, chunk) {
  const text = chunk.toString();
  job.logs.push(text);
  // Cap in-memory log to ~256KB
  let total = job.logs.reduce((n, s) => n + s.length, 0);
  while (total > 256 * 1024 && job.logs.length > 1) {
    total -= job.logs.shift().length;
  }
  for (const sub of job.subs) sub.write(`event: log\ndata: ${JSON.stringify(text)}\n\n`);
}

function finishJob(job, status, extra = {}) {
  job.status = status;
  Object.assign(job, extra);
  for (const sub of job.subs) {
    sub.write(`event: status\ndata: ${JSON.stringify({ status, ...extra })}\n\n`);
    sub.end();
  }
  job.subs.clear();
}

app.post("/api/projects/git", async (req, res) => {
  try {
    const { name, url, branch } = req.body || {};
    if (!url) return res.status(400).json({ error: "url required" });
    const projectName = safeProjectName(
      name || url.split("/").pop().replace(/\.git$/, "")
    );
    const target = projectPath(projectName);
    if (fs.existsSync(target)) {
      return res.status(409).json({ error: "project already exists" });
    }
    const jobId = `git-${++gitJobSeq}`;
    const args = ["clone", "--progress"];
    if (branch) args.push("--branch", branch, "--single-branch");
    args.push(url, target);
    // Use child_process.spawn directly so we can stream stderr progress
    // (git prints progress to stderr) and support kill.
    // `detached: true` puts git into its own process group so we can later
    // signal the whole group with `process.kill(-pid, ...)`. Otherwise a
    // SIGTERM to `git` alone leaves child helpers (git-remote-http, curl,
    // ssh, ...) blocking on network I/O and clone appears not to stop.
    const { spawn } = await import("node:child_process");
    const child = spawn("git", args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // We don't want Node to wait on this group when the parent exits.
    try {
      child.unref();
    } catch {}
    const job = {
      id: jobId,
      name: projectName,
      target,
      url,
      branch: branch || "",
      logs: [],
      subs: new Set(),
      status: "running",
      child,
      startedAt: Date.now(),
    };
    gitJobs.set(jobId, job);
    child.stdout.on("data", (c) => pushJobLog(job, c));
    child.stderr.on("data", (c) => pushJobLog(job, c));
    child.on("error", (err) => {
      pushJobLog(job, `\n[spawn error] ${err.message}\n`);
      finishJob(job, "error", { error: err.message });
    });
    child.on("close", async (code, signal) => {
      if (signal) {
        pushJobLog(job, `\n[killed by signal ${signal}]\n`);
        // Clean partial clone on cancel
        try {
          await fsp.rm(target, { recursive: true, force: true });
        } catch {}
        finishJob(job, "canceled", { exitCode: code, signal });
      } else if (code === 0) {
        try {
          await ensureSkillLinked(target);
        } catch (e) {
          pushJobLog(job, `\n[warn] link skill failed: ${e.message}\n`);
        }
        recordImportedAt(projectName);
        finishJob(job, "done", { exitCode: 0, name: projectName, path: target });
      } else {
        // Clean partial clone on failure so it doesn't collide next time
        try {
          await fsp.rm(target, { recursive: true, force: true });
        } catch {}
        finishJob(job, "error", { exitCode: code, error: `git exited with ${code}` });
      }
    });
    res.json({ jobId, name: projectName, target });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// SSE progress stream: replay existing logs then push updates until job ends.
app.get("/api/git-jobs/:id/events", (req, res) => {
  const job = gitJobs.get(req.params.id);
  if (!job) return res.status(404).end();
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();
  // Replay accumulated logs first
  for (const chunk of job.logs) {
    res.write(`event: log\ndata: ${JSON.stringify(chunk)}\n\n`);
  }
  if (job.status !== "running") {
    res.write(
      `event: status\ndata: ${JSON.stringify({
        status: job.status,
        exitCode: job.exitCode,
        error: job.error,
        name: job.name,
        path: job.target,
      })}\n\n`
    );
    return res.end();
  }
  job.subs.add(res);
  req.on("close", () => job.subs.delete(res));
});

// Cancel a running git clone (kills the whole git process group)
app.post("/api/git-jobs/:id/cancel", (req, res) => {
  const job = gitJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "job not found" });
  if (job.status !== "running")
    return res.status(409).json({ error: `job already ${job.status}` });

  const pid = job.child.pid;
  const killGroup = (sig) => {
    // Negative PID targets the process group leader (only works because
    // git was spawned with `detached: true`).
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {}
    }
  };

  pushJobLog(job, `\n[cancel requested by user]\n`);
  job.canceling = true;
  try {
    killGroup("SIGTERM");
    // Escalate to SIGKILL if git doesn't die within 3s. Some subprocesses
    // ignore SIGTERM while stuck on TCP connect.
    setTimeout(() => {
      if (job.status === "running") {
        pushJobLog(job, `\n[still alive after 3s, sending SIGKILL]\n`);
        killGroup("SIGKILL");
      }
    }, 3000);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Upload zip and extract
app.post(
  "/api/projects/zip",
  upload.single("file"),
  handleUploadError,
  async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "file required" });
    const projectName = safeProjectName(
      req.body.name || path.parse(req.file.originalname).name
    );
    const target = projectPath(projectName);
    if (fs.existsSync(target)) {
      return res.status(409).json({ error: "project already exists" });
    }
    await safeExtractZip(req.file.path, target);
    await fsp.unlink(req.file.path).catch(() => {});
    await ensureSkillLinked(target);
    recordImportedAt(projectName);
    res.json({ name: projectName, path: target });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/projects/:name", async (req, res) => {
  try {
    const target = projectPath(req.params.name);
    if (!fs.existsSync(target))
      return res.status(404).json({ error: "not found" });
    // If it's a symlink, unlink; otherwise remove recursively
    const st = await fsp.lstat(target);
    if (st.isSymbolicLink()) await fsp.unlink(target);
    else await fsp.rm(target, { recursive: true, force: true });
    // Also remove this project's pipeline state under each registered type:
    // <PIPELINE_STATE_ROOT>/<type>/<safeProjectName>.
    const stateProj = safeProjectName(req.params.name);
    const typeDirs = fs.existsSync(PIPELINE_STATE_ROOT)
      ? await fsp.readdir(PIPELINE_STATE_ROOT, { withFileTypes: true })
      : [];
    await Promise.all(
      typeDirs
        .filter((d) => d.isDirectory())
        .map((d) => {
          const stateDir = path.join(PIPELINE_STATE_ROOT, d.name, stateProj);
          if (!fs.existsSync(stateDir)) return null;
          return fsp.rm(stateDir, { recursive: true, force: true });
        })
        .filter(Boolean)
    );
    forgetProjectFromMeta(stateProj);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Zip-add filter shared by whole-project and sub-directory downloads:
// drops generated/management tool dirs (and anything nested under them)
// plus pipeline output files sitting at the top of the zipped folder.
function makeZipFilter(zipTop) {
  const excludedFiles = getAllPipelineOutputFiles();
  return (zipPath) => {
    const posixDir = path.posix.dirname(zipPath);
    const relative = zipPath.slice(zipTop.length + 1);
    if (relative && ZIP_EXCLUDE_TOP_DIRS.has(relative.split("/")[0])) {
      return false;
    }
    const basename = path.basename(zipPath);
    if (!excludedFiles.has(basename)) return true;
    // Only exclude files that sit at the top of the zipped folder; nested
    // files with the same name are preserved.
    return posixDir !== zipTop;
  };
}

// Download the whole project as a zip archive. Works for both symlinked
// (local-path) imports and real on-disk copies (git/zip) — we resolve
// the real path first so the archive contains the actual file contents.
// Pipeline-generated artifacts and stage-status files are left out so the
// exported archive only contains the user's source project.
// A ?path= query param narrows the download to one file (streamed raw)
// or one directory (zipped), both validated against the project root.
app.get("/api/projects/:name/zip", async (req, res) => {
  try {
    const target = projectPath(req.params.name);
    if (!fs.existsSync(target))
      return res.status(404).json({ error: "not found" });

    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (rel) {
      const { projectRoot, target: subTarget } =
        await resolveTargetInsideProject(req.params.name, rel);
      if (path.join(subTarget) === path.join(projectRoot)) {
        // path=. resolved to the project root: treat as whole-project download.
      } else {
        const st = await fsp.lstat(subTarget);
        const top = path.basename(rel);
        if (st.isFile()) {
          // Single file: stream the raw bytes so the download keeps the exact content.
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${encodeURIComponent(top)}"`
          );
          fs.createReadStream(subTarget).pipe(res);
          return;
        }
        if (!st.isDirectory())
          return res.status(400).json({ error: "不是文件或目录" });
        const zip = new AdmZip();
        zip.addLocalFolder(subTarget, top, makeZipFilter(top));
        const buf = zip.toBuffer();
        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${encodeURIComponent(top)}.zip"`
        );
        res.send(buf);
        return;
      }
    }

    const realPath = await fsp.realpath(target);
    const zip = new AdmZip();
    zip.addLocalFolder(realPath, req.params.name, makeZipFilter(req.params.name));
    const buf = zip.toBuffer();
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(req.params.name)}.zip"`
    );
    res.send(buf);
  } catch (e) {
    if (e.code === "ESCAPE" || e.code === "EINVAL")
      return res.status(400).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});


// ---------- Stateless transformation pipeline ----------

const pipelineManager = createPipelineManager({
  workspaceRoot: WORKSPACE_ROOT,
  stateRoot: PIPELINE_STATE_ROOT,
  dispatch: dispatchPipelinePrompt,
  signal: signalAgent,
  getSessionIdleMs: getAgentIdleMs,
  statusFileOnlyAgents: new Set(
    Object.keys(AGENTS).filter((id) => AGENTS[id].trustStatusFileOnly)
  ),
  interruptBeforeDispatchAgents: new Set(
    Object.keys(AGENTS).filter((id) => AGENTS[id].interruptBeforeDispatch)
  ),
});
// agentSession.js reads workspace tooling / busy-state via dependency injection to avoid circular imports.
setSessionDeps({
  projectPath,
  ensureSkillLinked,
  workspaceRoot: WORKSPACE_ROOT,
  isProjectBusy: (name) => pipelineManager.isProjectBusy(name),
});

registerPipelineRoutes(app, { pipelineManager, projectPath });

// Background auto-advance: a running pipeline keeps finishing its current
// stage and dispatching prompts even after the page is left / browser closed.
pipelineManager.startAutoReconcile();

app.get("/api/health", (_req, res) => res.json({ ok: true }));

// -- Filesystem browser for the "Local Path" import tab --
// Frontend calls `/api/fs/list?path=<absolute-path>` (path omitted → we
// return a synthetic list of "entry points": user's home + on Windows
// every drive letter). Response shape:
//   { path, parent, entries: [{ name, path, isDir, isSymlink }] }
// Only directories are exposed by default so the picker stays focused on
// "pick a project folder to symlink".
//
// Allowed roots are resolved in the following priority (first non-empty
// wins):
//   1. env `IMPORT_ALLOWED_ROOTS` — semicolon / comma separated absolute
//      paths. Highest priority so ops can override the persisted config
//      without editing files.
//   2. `.local-config.json` → `import.allowedRoots` (array of absolute
//      paths). Hand-edited only; not exposed to the settings UI.
//   3. Built-in default. `.local-config.json` is gitignored, so hard-coding
//      a sane default avoids "no file ⇒ nothing to browse until you create
//      one". By default the whole filesystem (`/`) is browsable; to narrow
//      it in containers/dev, set `IMPORT_ALLOWED_ROOTS` or `import.allowedRoots`.
// When the effective list is empty we fall back to "unrestricted" (null),
// matching the pre-existing behaviour of the free-form path input.
const DEFAULT_IMPORT_ALLOWED_ROOTS = ["/"];
function getAllowedRoots() {
  const envRaw = process.env.IMPORT_ALLOWED_ROOTS || "";
  let list = null;
  if (envRaw.trim()) {
    list = envRaw
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (Array.isArray(globalConfig.importAllowedRoots)) {
    // Explicitly configured — honour it even when empty (== unrestricted).
    list = globalConfig.importAllowedRoots
      .filter((s) => typeof s === "string" && s.trim())
      .map((s) => s.trim());
  } else {
    list = DEFAULT_IMPORT_ALLOWED_ROOTS.slice();
  }
  if (!list || list.length === 0) return null; // null = unrestricted
  return list.map((p) => path.resolve(p));
}
function isPathAllowed(abs, roots) {
  if (!roots) return true;
  return roots.some((root) => {
    // Compare with a trailing separator to avoid `/foo` matching `/foobar`.
    const r = root.endsWith(path.sep) ? root : root + path.sep;
    const a = abs.endsWith(path.sep) ? abs : abs + path.sep;
    return a === r || a.startsWith(r);
  });
}
// List the drive letters currently mounted on Windows. On non-Windows
// this returns an empty array (the caller falls back to "/" as root).
async function listWindowsDrives() {
  if (process.platform !== "win32") return [];
  const drives = [];
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    const root = `${letter}:\\`;
    try {
      await fsp.access(root);
      drives.push(root);
    } catch {}
  }
  return drives;
}
app.get("/api/fs/list", async (req, res) => {
  try {
    const roots = getAllowedRoots();
    const q = typeof req.query.path === "string" ? req.query.path : "";
    // Special case: no path → return "entry points": home dir + all drive
    // letters on Windows / root "/" on POSIX. When SRF_ALLOWED_ROOTS is
    // set we instead surface those roots as the top-level entries.
    if (!q) {
      let entries;
      if (roots) {
        entries = [];
        for (const r of roots) {
          try {
            const st = await fsp.stat(r);
            if (st.isDirectory()) {
              entries.push({
                name: r,
                path: r,
                isDir: true,
                isSymlink: false,
              });
            }
          } catch {}
        }
      } else {
        entries = [];
        const home = os.homedir();
        try {
          const st = await fsp.stat(home);
          if (st.isDirectory()) {
            entries.push({
              name: `~ (${home})`,
              path: home,
              isDir: true,
              isSymlink: false,
            });
          }
        } catch {}
        if (process.platform === "win32") {
          for (const d of await listWindowsDrives()) {
            entries.push({ name: d, path: d, isDir: true, isSymlink: false });
          }
        } else {
          entries.push({ name: "/", path: "/", isDir: true, isSymlink: false });
        }
      }
      return res.json({ path: "", parent: null, entries });
    }
    // Normalise the requested path and reject anything that doesn't
    // resolve to an absolute location we're allowed to touch.
    if (!path.isAbsolute(q)) {
      return res.status(400).json({ error: "path must be absolute" });
    }
    const abs = path.resolve(q);
    if (!isPathAllowed(abs, roots)) {
      return res.status(403).json({ error: "path is outside allowed roots" });
    }
    let st;
    try {
      st = await fsp.stat(abs);
    } catch (e) {
      return res.status(404).json({ error: e.message });
    }
    if (!st.isDirectory()) {
      return res.status(400).json({ error: "not a directory" });
    }
    let raw;
    try {
      raw = await fsp.readdir(abs, { withFileTypes: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
    const entries = [];
    for (const d of raw) {
      // Hide dotfiles / dotdirs by default — reduces noise (.git,
      // .DS_Store, node_modules-style caches show up but users can still
      // type them manually in the URL bar if needed).
      if (d.name.startsWith(".")) continue;
      let isDir = d.isDirectory();
      const isSymlink = d.isSymbolicLink();
      if (isSymlink) {
        // Resolve symlinks so we know whether the target is a directory;
        // dangling links are silently skipped rather than blowing up.
        try {
          const sub = await fsp.stat(path.join(abs, d.name));
          isDir = sub.isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) continue;
      entries.push({
        name: d.name,
        path: path.join(abs, d.name),
        isDir: true,
        isSymlink,
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "zh"));
    // Compute a parent path we can navigate to. `null` means "already at
    // the root of this filesystem"; the client then shows the entry-point
    // picker again.
    const parentDir = path.dirname(abs);
    const parent =
      parentDir && parentDir !== abs && isPathAllowed(parentDir, roots)
        ? parentDir
        : null;
    res.json({ path: abs, parent, entries });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Global config (currently: Anthropic API key / base URL / default model).
// Sensitive fields (the API key) are never returned verbatim to the client
// — we only expose a masked preview + "hasValue" flag so users can tell
// whether something is already stored without leaking the secret to
// anyone with browser-devtools access. Non-sensitive fields (base URL,
// model name) are returned in the clear so the input can be pre-filled.
// PUT accepts any subset of { anthropicApiKey, anthropicBaseUrl,
// anthropicModel }; setting a field to null / "" clears it.
function maskSecret(s) {
  if (!s || typeof s !== "string") return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}
function describeSecret(envName, cfgKey) {
  const envVal = process.env[envName] || "";
  const cfgVal = globalConfig[cfgKey] || "";
  const eff = envVal || cfgVal;
  return {
    hasValue: Boolean(eff),
    preview: maskSecret(eff),
    source: envVal ? "env" : cfgVal ? "config" : "none",
  };
}
function describePlain(envName, cfgKey) {
  const envVal = process.env[envName] || "";
  const cfgVal = globalConfig[cfgKey] || "";
  const eff = envVal || cfgVal;
  return {
    value: eff || "",
    source: envVal ? "env" : cfgVal ? "config" : "none",
  };
}
app.get("/api/config", (_req, res) => {
  res.json({
    anthropic: {
      apiKey: describeSecret("ANTHROPIC_API_KEY", "anthropicApiKey"),
      baseUrl: describePlain("ANTHROPIC_BASE_URL", "anthropicBaseUrl"),
      model: describePlain("ANTHROPIC_MODEL", "anthropicModel"),
    },
    openai: {
      apiKey: describeSecret("OPENAI_API_KEY", "openaiApiKey"),
      baseUrl: describePlain("OPENAI_BASE_URL", "openaiBaseUrl"),
      model: describePlain("OPENAI_MODEL", "openaiModel"),
    },
    // Enabled agents: the effective set after ENABLE_<ID> env filtering and
    // UI whitelist narrowing. Default (no whitelist, no env disables) = all
    // enabled, so the sidebar dropdown is never emptied after config loss.
    enabledAgents: enabledAgentIds(),
    // Agents visible / switchable on the settings "Agents" page: only those
    // allowed by env appear; disabled ones (e.g. qwen, off by default) don't.
    configurableAgents: configurableAgentIds(),
    // Disabled skills list (blacklist). Empty array by default = all enabled.
    disabledSkills: Array.isArray(globalConfig.disabledSkills)
      ? globalConfig.disabledSkills.slice()
      : [],
  });
});
app.put("/api/config", (req, res) => {
  try {
    const body = req.body || {};
    // baseURL normalization: strip trailing `/`. OpenAI SDK / REST endpoints
    // live under `/v1/...` and users often enter only the domain, so we
    // auto-append `/v1` when the baseUrl lacks a `/vN` suffix. Anthropic's
    // SDK builds `/v1/messages` paths itself, so the frontend must not append, only trim.
    const trimTrailingSlash = (v) => trimTrailingChars(v, "/");
    const normalizeOpenAiBaseUrl = (v) => {
      const trimmed = trimTrailingSlash(v);
      if (!trimmed) return trimmed;
      return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
    };
    const setStr = (bodyKey, cfgKey, transform) => {
      if (!Object.prototype.hasOwnProperty.call(body, bodyKey)) return;
      const v = body[bodyKey];
      if (v === null || v === "") {
        delete globalConfig[cfgKey];
      } else if (typeof v === "string") {
        const trimmed = v.trim();
        globalConfig[cfgKey] = transform ? transform(trimmed) : trimmed;
      } else {
        throw new Error(`${bodyKey} must be a string or null`);
      }
    };
    setStr("anthropicApiKey", "anthropicApiKey");
    setStr("anthropicBaseUrl", "anthropicBaseUrl", trimTrailingSlash);
    setStr("anthropicModel", "anthropicModel");
    setStr("openaiApiKey", "openaiApiKey");
    setStr("openaiBaseUrl", "openaiBaseUrl", normalizeOpenAiBaseUrl);
    setStr("openaiModel", "openaiModel");
    // Enabled-agents list: an array whose elements must be known AGENTS ids.
    // An absent field means "no change" (like other fields). Empty arrays
    // are rejected — at least one usable agent must remain, or the sidebar empties.
    if (Object.prototype.hasOwnProperty.call(body, "enabledAgents")) {
      const v = body.enabledAgents;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
        throw new Error("enabledAgents must be an array of strings");
      }
      const filtered = v.filter((id) => Object.prototype.hasOwnProperty.call(AGENTS, id));
      if (filtered.length === 0) {
        return res.status(400).json({ error: "至少需要启用一个智能体" });
      }
      globalConfig.enabledAgents = filtered;
    }
    // Disabled-skills list: array of skill directory names; empty array allowed (all enabled).
    let skillsChanged = false;
    if (Object.prototype.hasOwnProperty.call(body, "disabledSkills")) {
      const v = body.disabledSkills;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
        throw new Error("disabledSkills must be an array of strings");
      }
      // Keep as-is without intersecting with dirs — if the user deletes a
      // skill, the name vanishing from disk but lingering in disabled is harmless.
      globalConfig.disabledSkills = v.slice();
      skillsChanged = true;
    }
    saveConfig();
    // Sync .claude/skills in all imported projects with the new enabled set
    // instead of waiting for the next PTY spawn to take effect.
    if (skillsChanged) {
      syncSkillsAcrossProjects(WORKSPACE_ROOT).catch((e) =>
        console.warn("sync skills failed:", e.message)
      );
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Ping the Anthropic API with the (optionally overridden) API key and
// base URL to verify connectivity + credentials without spawning a full
// CLI session. Sends a minimal `POST /v1/messages` because that endpoint
// is the one every Claude-compatible proxy is guaranteed to implement
// (unlike `/v1/models`, which is optional and returns 404 on many
// third-party gateways). We also set BOTH `x-api-key` (Anthropic's own
// scheme) and `Authorization: Bearer …` (what most Chinese proxies /
// aliyun / volcengine gateways expect) so the same test works no matter
// which flavor of endpoint the user pointed us at.
//
// The request body uses max_tokens=1 to keep the round trip as cheap as
// possible while still being a well-formed message. The optional
// `model` from the body / config / defaults is included since some
// proxies reject the request outright when `model` doesn't match a
// whitelisted id.
app.post("/api/config/test-anthropic", async (req, res) => {
  const body = req.body || {};
  // The frontend "Test" button uses the input box values; if body explicitly
  // carries a field (even an empty string) it wins, with no fallback to saved
  // values; only absent fields fall back to env / globalConfig / defaults.
  const bodyHas = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const apiKey = bodyHas("apiKey")
    ? (typeof body.apiKey === "string" ? body.apiKey.trim() : "")
    : (process.env.ANTHROPIC_API_KEY || globalConfig.anthropicApiKey || "");
  const rawBase = bodyHas("baseUrl")
    ? (typeof body.baseUrl === "string" ? body.baseUrl.trim() : "")
    : (process.env.ANTHROPIC_BASE_URL ||
        globalConfig.anthropicBaseUrl ||
        "https://api.anthropic.com");
  const base = trimTrailingChars(rawBase, "/");
  const model = bodyHas("model")
    ? (typeof body.model === "string" ? body.model.trim() : "")
    : (process.env.ANTHROPIC_MODEL ||
        globalConfig.anthropicModel ||
        "claude-3-5-haiku-latest");
  if (!apiKey) {
    return res.status(400).json({ ok: false, error: "缺少 API 密钥" });
  }
  if (!base) {
    return res.status(400).json({ ok: false, error: "缺少 API 地址" });
  }
  if (!model) {
    return res.status(400).json({ ok: false, error: "缺少模型 ID" });
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 15000);
  try {
    const started = Date.now();
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Anthropic native scheme
        "x-api-key": apiKey,
        // Most Chinese-domestic proxies / aliyun / volcengine / OpenAI-
        // style gateways expect this header instead. Sending both is
        // harmless — servers just ignore the one they don't use.
        Authorization: `Bearer ${apiKey}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal: ctrl.signal,
    });
    const elapsedMs = Date.now() - started;
    let payload = null;
    try {
      payload = await r.json();
    } catch {
      // non-JSON — just report the status
    }
    if (!r.ok) {
      const msg =
        (payload && (payload.error?.message || payload.message)) ||
        `HTTP ${r.status}`;
      return res.json({
        ok: false,
        status: r.status,
        error: msg,
        elapsedMs,
        endpoint: base,
        model,
      });
    }
    return res.json({
      ok: true,
      status: r.status,
      elapsedMs,
      endpoint: base,
      model,
    });
  } catch (e) {
    return res.json({
      ok: false,
      error:
        e.name === "AbortError" ? "请求超时（15s）" : e.message || String(e),
      endpoint: base,
      model,
    });
  } finally {
    clearTimeout(timeout);
  }
});

// Ping an OpenAI-compatible endpoint with the (optionally overridden)
// API key / base URL to verify connectivity + credentials. Mirrors
// /api/config/test-anthropic but uses `POST /chat/completions` with
// `Authorization: Bearer <key>` and a minimal one-token request.
//
// The base URL defaults to the official OpenAI host; if the caller
// supplied a base without a `/vN` suffix we auto-append `/v1` so the
// same value works both for the official host and for third-party
// gateways whose users typically enter just the domain.
app.post("/api/config/test-openai", async (req, res) => {
  const body = req.body || {};
  // See the test-anthropic notes: fields explicitly present in body win,
  // and an empty string counts as the user deliberately clearing it.
  const bodyHas = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const apiKey = bodyHas("apiKey")
    ? (typeof body.apiKey === "string" ? body.apiKey.trim() : "")
    : (process.env.OPENAI_API_KEY || globalConfig.openaiApiKey || "");
  const rawBase = bodyHas("baseUrl")
    ? (typeof body.baseUrl === "string" ? body.baseUrl.trim() : "")
    : (process.env.OPENAI_BASE_URL ||
        globalConfig.openaiBaseUrl ||
        "https://api.openai.com");
  const trimmedBase = trimTrailingChars(rawBase, "/");
  const alreadyHasV = /\/v\d+$/.test(trimmedBase);
  const base = trimmedBase
    ? (alreadyHasV ? trimmedBase : `${trimmedBase}/v1`)
    : "";
  const model = bodyHas("model")
    ? (typeof body.model === "string" ? body.model.trim() : "")
    : (process.env.OPENAI_MODEL || globalConfig.openaiModel || "gpt-4o-mini");
  if (!apiKey) {
    return res.status(400).json({ ok: false, error: "缺少 API 密钥" });
  }
  if (!base) {
    return res.status(400).json({ ok: false, error: "缺少 API 地址" });
  }
  if (!model) {
    return res.status(400).json({ ok: false, error: "缺少模型 ID" });
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 15000);
  try {
    const started = Date.now();
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      signal: ctrl.signal,
    });
    const elapsedMs = Date.now() - started;
    let payload = null;
    try {
      payload = await r.json();
    } catch {
      // non-JSON — just report the status
    }
    if (!r.ok) {
      const msg =
        (payload && (payload.error?.message || payload.message)) ||
        `HTTP ${r.status}`;
      return res.json({
        ok: false,
        status: r.status,
        error: msg,
        elapsedMs,
        endpoint: base,
        model,
      });
    }
    return res.json({
      ok: true,
      status: r.status,
      elapsedMs,
      endpoint: base,
      model,
    });
  } catch (e) {
    return res.json({
      ok: false,
      error:
        e.name === "AbortError" ? "请求超时（15s）" : e.message || String(e),
      endpoint: base,
      model,
    });
  } finally {
    clearTimeout(timeout);
  }
});
app.get("/api/agents", (_req, res) => {
  // Effective enabled set: ENABLE_<ID> env vars are authoritative, then narrowed by the UI whitelist.
  const enabledIds = enabledAgentIds();
  // If the default agent is disabled, fall back to the first enabled one so the frontend never gets an unusable default.
  const defAgent = isAgentEnabled(DEFAULT_AGENT)
    ? DEFAULT_AGENT
    : enabledIds[0] || DEFAULT_AGENT;
  res.json({
    agents: Object.keys(AGENTS).map((id) => {
      let available = true;
      let reason;
      // The CLI is an optional dependency: report it unavailable when its binary
      // is not on PATH, regardless of the API-key state below.
      if (!isBinaryOnPath(AGENTS[id].cmd)) {
        available = false;
        reason = "未安装该 Agent CLI（可选依赖，默认不随服务分发）";
      } else if (id === "claude") {
        if (!hasAnthropicConfig()) {
          available = false;
          reason = "未配置 Anthropic API（可在设置→模型中配置）";
        }
      } else if (id === "qwen") {
        // Qwen Code natively supports both the OpenAI and Anthropic protocols
        if (!hasOpenAIConfig() &&!hasAnthropicConfig() ) {
          available = false;
          reason = "未配置 OpenAI API 或 Anthropic API（可在设置→模型中配置）";
        }
      } else if (id === "kimi") {
        // Kimi Code reuses the openai / anthropic config via a project-level config.toml.
        if (!hasOpenAIConfig() && !hasAnthropicConfig()) {
          available = false;
          reason = "未配置 OpenAI API 或 Anthropic API（可在设置→模型中配置）";
        }
      }

      return {
        id,
        label: AGENTS[id].label || id,
        cmd: AGENTS[id].cmd,
        available,
        reason,
        enabled: isAgentEnabled(id),
        // Whether it's visible in settings (env-gated), independent of the UI whitelist.
        configurable: agentEnabledByDefault(id),
      };
    }),
    default: defAgent,
  });
});

registerSkillRoutes(app, { saveConfig, upload, handleUploadError, workspaceRoot: WORKSPACE_ROOT });

// ---------- Source tree (read-only browsing) ----------
// Directories that we NEVER want to enumerate in the source browser. These
// either explode the tree (node_modules), are irrelevant (build outputs) or
// would break the git-status view (.git). Kept as a set so the check is O(1).
const TREE_IGNORE = new Set([
  ".git",
  ".github",
  ".claude",
  ".qwen",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".idea",
  ".vscode",
  ".DS_Store",
]);

// One level of children under :path (relative to project root). Returns
// { path, entries: [{name, type, size?}] } sorted directories-first,
// case-insensitive. Symlinks are followed via realpath so mounted projects
// work; escape attempts still fail the realpath containment check.
app.get("/api/projects/:name/tree", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (rel.includes("\0")) return res.status(400).json({ error: "bad path" });

    const projectRoot = await fsp.realpath(projectPath(name));
    const target = rel
      ? await fsp.realpath(path.join(projectRoot, rel))
      : projectRoot;
    if (target !== projectRoot && !target.startsWith(projectRoot + path.sep)) {
      return res.status(400).json({ error: "path escapes project" });
    }

    const st = await fsp.stat(target);
    if (!st.isDirectory())
      return res.status(400).json({ error: "not a directory" });

    const raw = await fsp.readdir(target, { withFileTypes: true });
    const entries = [];
    for (const d of raw) {
      if (TREE_IGNORE.has(d.name)) continue;
      let type = d.isDirectory() ? "dir" : d.isFile() ? "file" : null;
      let size;
      if (d.isSymbolicLink()) {
        try {
          const s = await fsp.stat(path.join(target, d.name));
          type = s.isDirectory() ? "dir" : s.isFile() ? "file" : null;
          if (type === "file") size = s.size;
        } catch {
          type = null; // dangling symlink
        }
      } else if (type === "file") {
        try {
          const s = await fsp.stat(path.join(target, d.name));
          size = s.size;
        } catch {}
      }
      if (!type) continue;
      entries.push({ name: d.name, type, size });
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    res.json({ path: rel.replace(/\\/g, "/"), entries });
  } catch (e) {
    if (e.code === "ENOENT") return res.status(404).json({ error: "not found" });
    res.status(500).json({ error: e.message });
  }
});

// Keep runtime/management artifact dirs (.stateless etc.) out of the
// user's git repo without touching the project's own .gitignore. They are
// written to the repo-private .git/info/exclude (same syntax as
// .gitignore, but never committed or shared with other clones). Reuses
// ZIP_EXCLUDE_TOP_DIRS so zip export and git stay on one ignore list.
// Idempotent: reads the file first and only appends missing patterns, so a
// repeated status poll costs a single tiny read after the first run.
async function ensureGitInfoExclude(projectRoot) {
  const infoDir = path.join(projectRoot, ".git", "info");
  const excludePath = path.join(infoDir, "exclude");
  let existing = "";
  try {
    existing = await fsp.readFile(excludePath, "utf8");
  } catch {
    // `git init` normally creates .git/info/exclude; if it is missing we
    // recreate it below.
  }
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const patterns = [...ZIP_EXCLUDE_TOP_DIRS]
    .map((d) => `/${d}/`)
    .filter((p) => !have.has(p));
  if (!patterns.length) return;
  const nl = existing.endsWith("\n") ? "" : "\n";
  const block = `${nl}# Managed by Mimic Refactorer (pipeline artifact dirs)${patterns
    .map((p) => `\n${p}`)
    .join("")}\n`;
  await fsp.mkdir(infoDir, { recursive: true });
  await fsp.appendFile(excludePath, block);
}

// Git status of a project (if it is a git repo). Returns per-file status
// codes normalized to a small vocabulary used by the file tree:
//   M = modified, A = added/staged-new, D = deleted, R = renamed,
//   U = conflicted, ? = untracked
// Non-repo projects return { isRepo: false } (HTTP 200) — the UI just skips
// coloring in that case.
app.get("/api/projects/:name/git-status", async (req, res) => {
  try {
    const { name } = req.params;
    const projectRoot = await fsp.realpath(projectPath(name));
    // Detect .git presence cheaply before invoking simple-git so we don't
    // pay the process spawn cost for non-repo projects (which is the common
    // case for zip imports).
    const dotGit = path.join(projectRoot, ".git");
    if (!fs.existsSync(dotGit)) return res.json({ isRepo: false });

    // Best-effort: keep pipeline artifact dirs out of the repo via the
    // repo-private .git/info/exclude. Fire-and-forget — a write failure must
    // never break the status response.
    ensureGitInfoExclude(projectRoot).catch(() => {});

    // Force git plumbing to emit English regardless of the host's LANG /
    // LC_ALL. Without this, on a zh_CN system `git status` returns localized
    // Chinese text (e.g. "On branch main" / "HEAD detached at v1.2.0"),
    // which simple-git's parser can't understand — it falls back to
    // `current: "HEAD"` and drops the tag/sha. Passing env at construction
    // time is the officially supported hook.
    const git = simpleGit({
      baseDir: projectRoot,
      env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "en_US" },
    });

    const status = await git.status();

    // Detect the current branch label using plumbing commands instead of
    // trusting simple-git's parser (which is fragile under non-English
    // locales). `symbolic-ref` exits non-zero when HEAD is detached —
    // that's how we branch. On detached HEAD we prefer an exact tag name
    // (matches what `git status` would print in English) and fall back to
    // the short sha.
    let branch = "";
    try {
      branch = (await git.raw(["symbolic-ref", "--short", "HEAD"])).trim();
    } catch {
      // detached
      let ref = "";
      try {
        ref = (
          await git.raw(["describe", "--tags", "--exact-match", "HEAD"])
        ).trim();
      } catch {
        try {
          ref = (await git.revparse(["--short", "HEAD"])).trim();
        } catch {}
      }
      branch = ref ? `HEAD detached at ${ref}` : "HEAD";
    }

    // simple-git's `status.files` gives per-file { path, index, working_dir }.
    // We flatten to a single normalized code, preferring the "most active"
    // side (worktree over index) so the color reflects what the user is
    // currently editing.
    const files = {};
    for (const f of status.files) {
      const w = f.working_dir;
      const i = f.index;
      let code = "M";
      if (w === "?" || i === "?") code = "?";
      else if (w === "A" || i === "A") code = "A";
      else if (w === "D" || i === "D") code = "D";
      else if (w === "R" || i === "R") code = "R";
      else if (w === "U" || i === "U") code = "U";
      else if (w === "M" || i === "M") code = "M";
      files[f.path.replace(/\\/g, "/")] = code;
    }

    res.json({
      isRepo: true,
      branch,
      ahead: status.ahead || 0,
      behind: status.behind || 0,
      files,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Return HEAD-vs-worktree content for a single file so the browser can
// compute an in-app diff without shelling out to `git diff` and parsing
// unified output. Both sides may be null (added / deleted).
//   status: same normalized code as /git-status (M/A/D/R/U/?)
//   isRepo: false when the project has no .git; the diff then simply treats
//           the file as new (oldContent=null), never an error — see below
//   oldContent: the file as of HEAD, or null if the file didn't exist
//   newContent: the file in the worktree, or null if it was deleted
//   binary/tooLarge: hard skips so the UI can show a friendly fallback
const DIFF_MAX_BYTES = 2 * 1024 * 1024;
app.get("/api/projects/:name/git-diff", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (!rel) return res.status(400).json({ error: "path required" });
    if (rel.includes("\0")) return res.status(400).json({ error: "bad path" });

    const projectRoot = await fsp.realpath(projectPath(name));
    // A project without .git (e.g. zip import) is NOT an error here: without
    // repo metadata `git show HEAD:<path>` below simply fails, oldContent
    // stays null and the file renders as new/untracked — the same way an
    // untracked file shows inside a repo. This mirrors /git-status, which
    // answers { isRepo: false } with HTTP 200 instead of failing.
    const isRepo = fs.existsSync(path.join(projectRoot, ".git"));

    // No repo, no HEAD: there is no baseline to diff against, and without one
    // a worktree snapshot is meaningless (nothing to compare it to). Skip
    // reading the file and return a tiny body instead of shipping the whole
    // file content over the wire — the UI only uses this endpoint to compare
    // against HEAD, and the file's real content is served by /source.
    if (!isRepo) {
      return res.json({
        path: rel.replace(/\\/g, "/"),
        isRepo: false,
        status: "A",
        oldContent: null,
        newContent: null,
        mtime: null,
      });
    }

    // Forced-English env (same rationale as /git-status).
    const git = simpleGit({
      baseDir: projectRoot,
      env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "en_US" },
    });

    // Read the HEAD version via `git show HEAD:<path>`. It fails when the
    // file didn't exist at HEAD (i.e. this is a newly-added/untracked
    // file), which we translate to oldContent = null.
    // We use forward-slash paths inside git (git's canonical form) even
    // on Windows so the ref parses correctly.
    const gitRel = rel.replace(/\\/g, "/");
    let oldContent = null;
    let oldMissing = false;
    try {
      // Cap old-side size using `cat-file -s` first — this avoids piping a
      // 100MB blob through the child process just to reject it.
      const size = parseInt(
        (
          await git.raw(["cat-file", "-s", `HEAD:${gitRel}`])
        ).trim(),
        10
      );
      if (Number.isFinite(size) && size > DIFF_MAX_BYTES) {
        return res.json({
          path: gitRel,
          tooLarge: true,
          size,
          limit: DIFF_MAX_BYTES,
        });
      }
      oldContent = await git.raw(["show", `HEAD:${gitRel}`]);
    } catch {
      oldMissing = true;
    }

    // Worktree version. Might be missing (file was deleted).
    let newContent = null;
    let newMissing = false;
    let newMtime = null;
    const absNew = path.join(projectRoot, rel);
    try {
      const st = await fsp.stat(absNew);
      if (!st.isFile()) return res.status(400).json({ error: "not a file" });
      newMtime = st.mtimeMs;
      if (st.size > DIFF_MAX_BYTES) {
        return res.json({
          path: gitRel,
          tooLarge: true,
          size: st.size,
          limit: DIFF_MAX_BYTES,
          mtime: newMtime,
        });
      }
      newContent = await fsp.readFile(absNew, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") newMissing = true;
      else throw e;
    }

    // Cheap binary sniff: NUL byte in either side ⇒ treat as binary and
    // let the UI show a "binary — cannot preview" message.
    const isBinary =
      (oldContent && oldContent.includes("\0")) ||
      (newContent && newContent.includes("\0"));
    if (isBinary) {
      return res.json({ path: gitRel, binary: true });
    }

    // Derive a status label from what we found. It doesn't have to match
    // /git-status exactly — the UI mostly uses it to pick a headline.
    let status = "M";
    if (oldMissing && !newMissing) status = "A";
    else if (!oldMissing && newMissing) status = "D";
    else if (!oldMissing && !newMissing && oldContent === newContent) {
      // Byte-identical to HEAD: nothing to diff, so shipping the whole file
      // content (twice — old + new) buys nothing; the UI already has the
      // worktree version via /source and can use it as the HEAD baseline
      // (they are equal). Report "C" (clean) with both sides null.
      status = "C";
      oldContent = null;
      newContent = null;
    }

    res.json({
      path: gitRel,
      isRepo,
      status,
      oldContent: oldMissing ? null : oldContent,
      newContent: newMissing ? null : newContent,
      mtime: newMtime,
    });
  } catch (e) {
    if (e.code === "ENOENT") return res.status(404).json({ error: "not found" });
    res.status(500).json({ error: e.message });
  }
});

// Pipeline artifacts / noise files to exclude from stage-4 "before/after"
// diff stats. To exclude more, just append a path pattern to this list.
const REFACTOR_DIFF_IGNORE = [
  /(^|\/)\.stateless(\/|$)/, // stateless refactor artifacts
  /(^|\/)\.heterogeneity(\/|$)/, // heterogeneity refactor artifacts
  /\.snapshots(\/|$)/,        // per-round rollback snapshots
  /(^|\/)\.claude(\/|$)/,     // Claude/OpenCode/Kimi config dir
  /(^|\/)\.qwen(\/|$)/,       // Qwen config dir
  /(^|\/)coverage\.out$/,     // Go coverage output file
];

// Aggregate refactor change stats via git (worktree vs HEAD = before/after).
// No model needed; feeds the stage-4 "before/after" view. Projects without
// .git return isRepo:false so the frontend hides the block. Pipeline artifacts
// in REFACTOR_DIFF_IGNORE are excluded so they don't pollute the change stats.
app.get("/api/projects/:name/refactor-diff-stats", async (req, res) => {
  // File-type detection: test files (test/spec naming or test dirs) vs source.
  const isTestFile = (p) => {
    const dir = "/" + p.replace(/\\/g, "/").toLowerCase();
    if (/\/(test|tests|__tests__|spec|specs|testing)\//.test(dir)) return true;
    const base = (p.split(/[\\/]/).pop() || p).toLowerCase();
    return (
      /(^|[._-])test([._-]|$)/.test(base) ||
      /(^|[._-])spec([._-]|$)/.test(base) ||
      /_test\./.test(base) ||
      /\.test\./.test(base) ||
      /\.spec\./.test(base)
    );
  };
  try {
    const { name } = req.params;
    const projectRoot = await fsp.realpath(projectPath(name));
    if (!fs.existsSync(path.join(projectRoot, ".git"))) {
      return res.json({ isRepo: false });
    }
    const git = simpleGit({
      baseDir: projectRoot,
      env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "en_US" },
    });

    const isPipelineArtifact = (p) => REFACTOR_DIFF_IGNORE.some((re) => re.test(p));

    // File states: "??" untracked (added), "M" modified, "A" added, "D" deleted, "R" renamed.
    // -uall expands untracked dirs into individual files so a whole dir isn't collapsed into one entry.
    let porcelain = "";
    try {
      porcelain = await git.raw(["status", "--porcelain", "-uall"]);
    } catch {
      porcelain = "";
    }
    const files = { added: 0, modified: 0, deleted: 0 };
    const perFile = [];
    const untracked = [];
    for (const line of porcelain.split("\n")) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2);
      let p = line.slice(3);
      const arrow = p.indexOf(" -> ");
      if (arrow !== -1) p = p.slice(arrow + 4); // renamed: take the new path
      p = p.replace(/(?:^"|"$)/g, "");
      if (isPipelineArtifact(p)) continue;
      if (code.includes("?")) {
        untracked.push(p);
        files.added++;
      } else if (code.includes("A")) {
        files.added++;
        perFile.push({ path: p, status: "A" });
      } else if (code.includes("D")) {
        files.deleted++;
        perFile.push({ path: p, status: "D" });
      } else {
        files.modified++;
        perFile.push({ path: p, status: "M" });
      }
    }

    // Added/deleted line counts for tracked files (worktree vs HEAD).
    let numstat = "";
    try {
      numstat = await git.raw(["diff", "--numstat", "HEAD"]);
    } catch {
      numstat = "";
    }
    const lineMap = new Map(); // path -> { added, deleted }
    for (const line of numstat.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const [a, d, p] = parts;
      if (isPipelineArtifact(p)) continue;
      const added = a === "-" ? 0 : parseInt(a, 10) || 0;
      const deleted = d === "-" ? 0 : parseInt(d, 10) || 0;
      lineMap.set(p, { added, deleted });
    }

    const lines = { added: 0, deleted: 0 };
    for (const v of lineMap.values()) {
      lines.added += v.added;
      lines.deleted += v.deleted;
    }
    // Untracked (added) files: all lines count as added (size-capped; skip over-limit/unreadable).
    // Lines count actual lines: trailing newline doesn't add 1, empty file counts 0 (matches git).
    for (const p of untracked) {
      try {
        const abs = path.join(projectRoot, p);
        const st = await fsp.stat(abs);
        if (st.isFile() && st.size <= 2 * 1024 * 1024) {
          const content = await fsp.readFile(abs, "utf8");
          const n =
            content.length === 0
              ? 0
              : (content.match(/\n/g) || []).length + (content.endsWith("\n") ? 0 : 1);
          lines.added += n;
          perFile.push({ path: p, status: "A", added: n, deleted: 0 });
        }
      } catch {
        // ignore missing/unreadable
      }
    }
    // Merge numstat line counts into perFile (added/deleted/renamed files appear in numstat too).
    const byPath = new Map(perFile.map((e) => [e.path, e]));
    for (const [p, v] of lineMap) {
      const e = byPath.get(p);
      if (e) {
        e.added = v.added;
        e.deleted = v.deleted;
      } else {
        perFile.push({ path: p, status: "M", added: v.added, deleted: v.deleted });
      }
    }
    // Tag file type (source / test).
    for (const e of perFile) {
      e.type = isTestFile(e.path) ? "test" : "src";
    }

    res.json({ isRepo: true, files, lines, perFile });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Read a code snippet from a project source file. Used by the human-review
// UI to preview the exact lines flagged by a stateless finding without
// leaving the browser. Read-only, size-capped, and restricted to files
// under the project root (following symlinks so imported-by-symlink
// projects still work).
app.get("/api/projects/:name/source", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (!rel) return res.status(400).json({ error: "path required" });
    if (rel.includes("\0")) return res.status(400).json({ error: "bad path" });

    // Resolve the project directory through any symlink so realpath
    // comparisons work for locally-mounted projects.
    const projectRoot = await fsp.realpath(projectPath(name));
    const target = await fsp.realpath(path.join(projectRoot, rel));
    if (target !== projectRoot && !target.startsWith(projectRoot + path.sep)) {
      return res.status(400).json({ error: "path escapes project" });
    }

    const st = await fsp.stat(target);
    if (!st.isFile()) return res.status(400).json({ error: "not a file" });
    // Refuse to stream huge binaries; 2MB is plenty for source files.
    if (st.size > 2 * 1024 * 1024)
      return res.status(413).json({ error: "file too large" });

    const from = Math.max(1, parseInt(req.query.from, 10) || 1);
    const to = Math.max(from, parseInt(req.query.to, 10) || from);
    const whole = String(req.query.whole || "") === "1";
    // Cap the returned window so a malicious/huge range can't stall the UI.
    const MAX_LINES = 400;
    const context = Math.max(0, parseInt(req.query.context, 10) || 5);

    const buf = await fsp.readFile(target, "utf8");
    const allLines = buf.split(/\r?\n/);

    let startLine, endLine;
    if (whole) {
      startLine = 1;
      endLine = allLines.length;
    } else {
      startLine = Math.max(1, from - context);
      endLine = Math.min(to + context, startLine + MAX_LINES - 1);
    }
    const slice = allLines.slice(startLine - 1, endLine);

    res.json({
      path: rel.replace(/\\/g, "/"),
      totalLines: allLines.length,
      startLine,
      endLine: startLine + slice.length - 1,
      highlightFrom: from,
      highlightTo: to,
      lines: slice,
      mtime: st.mtimeMs,
    });
  } catch (e) {
    if (e.code === "ENOENT") return res.status(404).json({ error: "not found" });
    res.status(500).json({ error: e.message });
  }
});

// Overwrite an existing source file inside a project (edit mode of the
// source browser). Write-only to files that already exist — creating new
// files / renaming / deleting is intentionally out of scope for now.
// Uses the same path-containment check as GET /source so a crafted path
// can never escape the project root.
app.put("/api/projects/:name/source", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (!rel) return res.status(400).json({ error: "path required" });
    if (rel.includes("\0")) return res.status(400).json({ error: "bad path" });

    const content = typeof req.body === "string" ? req.body : req.body?.content;
    if (typeof content !== "string")
      return res.status(400).json({ error: "content required" });
    if (Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024)
      return res.status(413).json({ error: "file too large" });

    const projectRoot = await fsp.realpath(projectPath(name));
    const target = await fsp.realpath(path.join(projectRoot, rel));
    if (target !== projectRoot && !target.startsWith(projectRoot + path.sep)) {
      return res.status(400).json({ error: "path escapes project" });
    }

    const st = await fsp.stat(target);
    if (!st.isFile()) return res.status(400).json({ error: "not a file" });
    // Refuse binary files: editing them through a text box would corrupt
    // them, and the diff view already marks them as un-previewable.
    const buf = await fsp.readFile(target);
    if (buf.includes(0)) return res.status(400).json({ error: "binary file" });

    await fsp.writeFile(target, content, "utf8");
    res.json({ ok: true, mtime: Date.now() });
  } catch (e) {
    if (e.code === "ENOENT") return res.status(404).json({ error: "not found" });
    res.status(500).json({ error: e.message });
  }
});

// ---------- File-system operations (source-browser context menu) ----------
// Basic create / rename / delete of files and directories *inside* a
// project. The tree previously was read-only; these endpoints power the
// right-click menu. All use a containment check so a crafted path can never
// escape the project root.

// Resolve a project-relative path to an absolute path inside the project
// root. The target itself may not exist yet (create / rename targets), so
// the deepest existing ancestor is resolved through realpath and checked
// against the project root — same guarantee as /tree and /source, but it
// also rejects crafted parents (or symlinked ancestors) that would smuggle
// the operation outside the project.
async function resolveTargetInsideProject(name, rel) {
  const projectRoot = await fsp.realpath(projectPath(name));
  if (rel.includes("\0"))
    throw Object.assign(new Error("bad path"), { code: "EINVAL" });
  const resolved = path.resolve(projectRoot, rel);
  if (resolved !== projectRoot && !resolved.startsWith(projectRoot + path.sep)) {
    throw Object.assign(new Error("path escapes project"), { code: "ESCAPE" });
  }
  // Walk up to the deepest existing ancestor, validating its real path.
  let probe = resolved;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      if (real !== projectRoot && !real.startsWith(projectRoot + path.sep)) {
        throw Object.assign(new Error("path escapes project"), {
          code: "ESCAPE",
        });
      }
      break;
    } catch (e) {
      if (e.code === "ESCAPE") throw e;
      if (e.code !== "ENOENT" && e.code !== "EACCES") throw e;
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw Object.assign(new Error("path escapes project"), {
          code: "ESCAPE",
        });
      }
      probe = parent;
    }
  }
  return { projectRoot, target: resolved };
}

// Create a new file or directory. type ∈ {file, dir}; files start empty
// (an optional content is capped like saveSource). The target must not
// already exist.
app.post("/api/projects/:name/fs", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.body?.path || "").replace(/^[/\\]+/, "");
    const type = req.body?.type;
    if (!rel || !["file", "dir"].includes(type)) {
      return res
        .status(400)
        .json({ error: "path and type ('file'|'dir') required" });
    }

    let content = "";
    if (type === "file" && req.body?.content != null) {
      content = String(req.body.content);
      if (Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024)
        return res.status(413).json({ error: "file too large" });
    }

    const { target } = await resolveTargetInsideProject(name, rel);
    let exists = true;
    try {
      await fsp.access(target);
    } catch {
      exists = false;
    }
    if (exists) return res.status(409).json({ error: "目标已存在" });

    if (type === "dir") {
      await fsp.mkdir(target);
    } else {
      await fsp.writeFile(target, content, "utf8");
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "ESCAPE" || e.code === "EINVAL")
      return res.status(400).json({ error: e.message });
    if (e.code === "ENOENT")
      return res.status(404).json({ error: "父目录不存在" });
    res.status(500).json({ error: e.message });
  }
});

// Rename / move a file or directory inside the project. The destination
// must not already exist and may not live inside the source (moving a
// directory into its own subtree).
app.put("/api/projects/:name/fs", async (req, res) => {
  try {
    const { name } = req.params;
    const from = String(req.body?.from || "").replace(/^[/\\]+/, "");
    const to = String(req.body?.to || "").replace(/^[/\\]+/, "");
    if (!from || !to) {
      return res.status(400).json({ error: "from and to required" });
    }

    const { target: src } = await resolveTargetInsideProject(name, from);
    const { projectRoot, target: dst } = await resolveTargetInsideProject(
      name,
      to
    );
    if (path.join(src) === path.join(dst))
      return res.status(400).json({ error: "目标与源相同" });
    // Only directories can contain their own subtree; a dir dst under src is
    // always invalid, a file dst under src is impossible (a file has no
    // children) so comparing against src + sep covers both.
    if (dst.startsWith(projectRoot) && dst.startsWith(src + path.sep)) {
      return res
        .status(400)
        .json({ error: "不能将目录移动到自身的子目录" });
    }

    let dstExists = true;
    try {
      await fsp.access(dst);
    } catch {
      dstExists = false;
    }
    if (dstExists) return res.status(409).json({ error: "目标已存在" });

    await fsp.rename(src, dst);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "ESCAPE" || e.code === "EINVAL")
      return res.status(400).json({ error: e.message });
    if (e.code === "ENOENT")
      return res.status(404).json({ error: "源不存在" });
    res.status(500).json({ error: e.message });
  }
});

// Delete a file, or a directory (recursively). Kept out of reach of the
// project root via the same containment check as the other fs routes.
app.delete("/api/projects/:name/fs", async (req, res) => {
  try {
    const { name } = req.params;
    const rel = String(req.query.path || "").replace(/^[/\\]+/, "");
    if (!rel) return res.status(400).json({ error: "path required" });

    const { target } = await resolveTargetInsideProject(name, rel);
    const st = await fsp.lstat(target);
    if (st.isDirectory()) {
      await fsp.rm(target, { recursive: true, force: false });
    } else {
      await fsp.unlink(target);
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.code === "ESCAPE" || e.code === "EINVAL")
      return res.status(400).json({ error: e.message });
    if (e.code === "ENOENT")
      return res.status(404).json({ error: "路径不存在" });
    res.status(500).json({ error: e.message });
  }
});

// ---------- Static frontend (production mode) ----------
// Backend serves web/dist (frontend build output) directly, with API and
// terminal WebSocket on the same origin /api, /ws — no extra reverse proxy.
// In dev mode dist doesn't affect Vite dev server (5175); 5174 just also serves the build output.
const WEB_DIST = process.env.WEB_DIST || path.resolve(__dirname, "../../web/dist");
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  // SPA fallback: any GET/HEAD that isn't /api or /ws serves index.html.
  // Must be registered after all API routes (here at the end) so it doesn't swallow /api routes.
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path.startsWith("/api/") || req.path.startsWith("/ws/")) return next();
    res.sendFile(path.join(WEB_DIST, "index.html"));
  });
}

// ---------- WebSocket PTY (AI Agent shell) ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws/shell" });

// List active sessions (for future UI)
app.get("/api/sessions", (_req, res) => {
  res.json({
    sessions: [...sessions.entries()].map(([key, s]) => ({
      key,
      name: s.projectName,
      agent: s.agent,
      cwd: s.cwd,
      clients: s.clients.size,
      startedAt: s.startedAt,
      bufferBytes: s.buffer.length,
    })),
  });
});

// Kill a session (fresh restart). Accepts ?agent=<id>; defaults to
// killing all sessions for that project.
app.delete("/api/sessions/:name", (req, res) => {
  const wantAgent = req.query.agent ? String(req.query.agent) : null;
  const targets = [];
  for (const [key, s] of sessions.entries()) {
    if (s.projectName !== req.params.name) continue;
    if (wantAgent && s.agent !== wantAgent) continue;
    targets.push(key);
  }
  if (targets.length === 0) return res.status(404).json({ error: "no session" });
  for (const key of targets) {
    const s = sessions.get(key);
    if (!s) continue;
    try {
      s.pty.kill();
    } catch {}
    sessions.delete(key);
  }
  res.json({ ok: true, killed: targets.length });
});

// Nothing to persist on shutdown any more — CLI-side session storage
// survives on its own and any in-memory buffer is fine to drop.
function shutdown() {
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Heartbeat: terminate WebSocket connections that stop answering pings. A
// connection that misses its pong is genuinely dead (network drop / half-open
// TCP) — browsers answer pings with pongs automatically at the protocol level,
// so no frontend code is needed. Terminating it fires the server-side close
// handler (clients count drops) and, crucially, makes the BROWSER see onclose
// too, so the UI stops believing a dead connection is "connected" and stops
// dispatching prompts into a session nobody is watching.
wss.on("connection", (ws, req) => {
  // Browser WebSocket cannot send an Authorization header, so the token
  // arrives as a ?token= query parameter. Reject unauthenticated shell
  // connections with 1008 (policy violation) before any PTY is spawned.
  if (AUTH_TOKEN) {
    let provided = "";
    try {
      provided = new URL(req.url || "/", "http://localhost").searchParams.get(
        "token"
      ) || "";
    } catch {
      provided = "";
    }
    if (!tokenProvided(provided)) {
      ws.close(1008, "unauthorized");
      return;
    }
  }
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });
  handleWsConnection(ws, req);
});
const HEARTBEAT_INTERVAL_MS = 30000;
const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }
}, HEARTBEAT_INTERVAL_MS);
wss.on("close", () => clearInterval(heartbeatTimer));

server.listen(PORT, BIND_HOST, () => {
  console.log(
    `[stateless-refactorer] server listening on http://${BIND_HOST}:${PORT}` +
      (isLoopbackHost(BIND_HOST) ? " (local-only)" : "")
  );
  console.log(
    AUTH_TOKEN
      ? "  auth: ENABLED (AUTH_TOKEN is set; API and WebSocket require a token)"
      : "  auth: disabled (local mode; loopback-only bind)"
  );
  console.log(`  workspace: ${WORKSPACE_ROOT}`);
  console.log(`  pipelines: ${PIPELINE_STATE_ROOT}`);
  console.log(`  skills: ${SKILLS_DIR}`);
  // Sync skills + per-agent configs (incl. Kimi's .kimi-code) into every
  // already-imported project so the files exist without waiting for a PTY
  // spawn or a config change.
  syncSkillsAcrossProjects(WORKSPACE_ROOT).catch((e) =>
    console.warn("startup skill sync failed:", e.message)
  );
});
