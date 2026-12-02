// Agent registry, config generation, and session / PTY management.
//
// Centralizes all agent-related logic:
//   - The AGENTS registry (each AI Agent CLI backend) plus default agent /
//     enabled resolution
//   - Auth environment variable injection (agentEnvOverrides, etc.)
//   - Per-agent project-level config file generation (.claude/settings*.json,
//     opencode.json, .kimi-code/config.toml, .qwen/settings.json)
//   - Session registry (sessions) and session lifecycle (createSession)
//   - PTY output buffering and terminal mode tracking
//   - Pipeline dispatch (dispatchPipelinePrompt / signalAgent / getAgentIdleMs)
//   - WebSocket connection handling (handleWsConnection)
//
// Dependency injection (to avoid a circular import with index.js):
//   - setGlobalConfigGetter(() => globalConfig): reads the latest global config
//   - setSessionDeps({ projectPath, ensureSkillLinked, workspaceRoot, isProjectBusy }): workspace tools / busy check

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// node-pty is a native module and cannot be bundled into the pkg snapshot; it
// must be placed externally in the node_modules folder next to the executable.
// However, module resolution inside the pkg snapshot searches node_modules along
// C:\snapshot\... and will never hit the directory beside the exe — so a static
// import won't work here. We relocate at runtime instead: try normal resolution
// first (dev mode / running from source), and on failure re-anchor require to
// the exe's directory and retry (packaged mode, where the build script copies
// node-pty to <exeDir>/node_modules/).
const requireFromSource = createRequire(import.meta.url);
function loadNodePty() {
  try {
    return requireFromSource("node-pty");
  } catch {
    // Packaged build: re-resolve using the exe's directory as the require anchor
    const exeDirRequire = createRequire(
      path.join(path.dirname(process.execPath), "package.json")
    );
    return exeDirRequire("node-pty");
  }
}
const { spawn: ptySpawn } = loadNodePty();

// ESC byte produced at runtime. Writing the byte literally, as a \x1b/\u001b
// escape, inside a regex literal OR directly in a RegExp constructor's string
// argument is all flagged by S6324 (the rule folds the literal and evaluates
// the escape). Patterns below therefore concatenate this runtime constant,
// which the static rule cannot resolve.
const ESC = String.fromCharCode(27);

// Control keys stripped from pipeline prompts:
//   0x03 Ctrl+C (SIGINT), 0x04 Ctrl+D (EOF), 0x1a Ctrl+Z (SIGTSTP), 0x1c Ctrl+\ (SIGQUIT)
const PROMPT_BLOCKED_CODEPOINTS = new Set([3, 4, 26, 28]);
function stripPromptControlChars(str) {
  let out = "";
  for (const ch of String(str)) {
    if (!PROMPT_BLOCKED_CODEPOINTS.has(ch.codePointAt(0))) out += ch;
  }
  return out;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Linear (regex-free) string helpers. Nested-quantifier regexes such as
// /\/+$/ or /\r+$/ are flagged as ReDoS hotspots (S5852); simple index
// scans do the same job in O(n) with no backtracking.
function trimTrailingChars(str, ch) {
  let end = str.length;
  while (end > 0 && str[end - 1] === ch) end -= 1;
  return str.slice(0, end);
}
function trimEdgeChars(str, ch) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === ch) start += 1;
  while (end > start && str[end - 1] === ch) end -= 1;
  return start === 0 && end === str.length ? str : str.slice(start, end);
}
// Convert CRLF / lone LF to CR (the terminal Enter key) without regex.
function lfToCr(str) {
  let out = "";
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "\n") {
      if (str[i - 1] !== "\r") out += "\r";
    } else {
      out += ch;
    }
  }
  return out;
}

// Skills live under this directory in the repo (one subdir per skill)
export const SKILLS_DIR =
  process.env.SKILLS_DIR || path.resolve(__dirname, "../../skills");

// Global config getter: injected by index.js at module load time. Defaults to
// an empty object so it doesn't throw when not injected (e.g. standalone use).
let globalConfigGetter = () => ({});
export function setGlobalConfigGetter(fn) {
  globalConfigGetter = fn;
}
// Read the latest global config from this module and external modules.
export function getGlobalConfig() {
  return globalConfigGetter();
}

// Session-layer external deps (injected by index.js to avoid a circular import); defaults are only a fallback.
const deps = {
  projectPath: (name) => name,
  ensureSkillLinked: async () => {},
  workspaceRoot: process.cwd(),
  isProjectBusy: async () => false,
};
export function setSessionDeps(overrides) {
  Object.assign(deps, overrides);
}

// AI Agent CLI backends. Each entry describes how to launch the agent
// interactively and how to ask it to resume the previous conversation.
// The active backend is chosen per-connection by the client via ?agent=<id>.
//
// Field reference:
//   cmd                  — launch command (may carry persistent args, e.g. opencode's --auto /
//                           qwen's --yolo auto-approval, so the pipeline doesn't stall on prompts)
//   resumeArgs           — args to resume the last session (claude/opencode
//                           use -c, qwen uses --continue)
//   stdinLaunch          — inject the startup script via login-shell stdin (TUI agents need this
//                           so xterm has time to finish measuring CJK fonts before painting)
//   waitReadyOnCreate    — wait for the TUI to be ready before dispatching the prompt
//   prePromptKeys        — key sequence sent before the prompt (exit sub-view / clear line)
//   promptWriteDelayMs   — pause after writing the prompt, before pressing Enter
//   trustStatusFileOnly  — a stage is done only when the explicit status file exists
//                           (stateless-pipeline-status.json); no artifact heuristic
//   interruptBeforeDispatch — send an ESC interrupt before advancing a stage (safety net)
//   configFile           — default config template name, under <repo>/agents/
//                          (JSON for claude/opencode/qwen, TOML for kimi)
export const AGENTS = {
  claude: {
    label: "Claude Code",
    cmd: process.env.CLAUDE_CMD || "claude",
    // Claude Code CLI: `claude -c` continues the most recent session.
    resumeArgs: ["-c"],
    configFile: "claude-default.json",
    // Wait for the freshly spawned Claude TUI to paint before writing a prompt.
    // Without this, a resume after a long pause (session reaped) writes the resume
    // prompt into an uninitialized TUI and it is swallowed — the pipeline then
    // marks the next stage running but the skill never advances.
    waitReadyOnCreate: true,
    pauseKeys: [
      { keys: "\x1b", delay: 1000 }, //ESC1 exits the subagent
      { keys: "\x1b", delay: 300 },  // ESC2 exits the session
      { keys: "\x01", delay: 50 }, // Ctrl+A
      { keys: "\x0b"}, // Ctrl+K
    ],
  },
  opencode: {
    label: "OpenCode",
    cmd: process.env.OPENCODE_CMD || "opencode --auto",
    // OpenCode: `opencode -c` / `opencode --continue` continues the most
    // recent session. `--auto` auto-approves permission prompts so the
    // pipeline workbench doesn't hang waiting for user confirmation.
    resumeArgs: ["-c"],
    configFile: "opencode-default.json",
    stdinLaunch: true,
    waitReadyOnCreate: true,
    promptWriteDelayMs: 300,
    // After a stage finishes, OpenCode usually stays in the subagent sub-view:
    // UP exits back to the main input box; Ctrl+A (line start) + Ctrl+K (end of line) force-clear the previous prompt.
    prePromptKeys: [
      { keys: "\x1b[A", delay: 500 }, // UP
      { keys: "\x01", delay: 50 }, // Ctrl+A
      { keys: "\x0b", delay: 300 }, // Ctrl+K
    ],
    pauseKeys: [
      { keys: "\x1b[A", delay: 500 }, // UP
      { keys: "\x01", delay: 50 }, // Ctrl+A
      { keys: "\x0b", delay: 300 }, // Ctrl+K
      { keys: "\x1b", delay: 50 },
      { keys: "\x1b" }, // ESC2 exits the session
    ],
    trustStatusFileOnly: true,
    interruptBeforeDispatch: true,
  },
  kimi: {
    label: "Kimi Code",
    cmd: process.env.KIMI_CMD || "kimi --auto",
    // Kimi Code (Moonshot AI): `--continue` resumes the most recent session
    // in this directory; `--auto` starts in auto permission mode (fully
    // autonomous — approvals handled automatically).
    resumeArgs: ["--continue"],
    stdinLaunch: true,
    waitReadyOnCreate: true,
    trustStatusFileOnly: true,
    promptWriteDelayMs: 300,
    configFile: "kimi-default.toml",
    pauseKeys: [
      { keys: "\x1b", delay: 1000 }, //ESC1 exits the subagent
      { keys: "\x1b", delay: 50 },  // ESC2 exits the session
      { keys: "\x01", delay: 50 }, // Ctrl+A
      { keys: "\x0b"}, // Ctrl+K
    ],
  },
  qwen: {
    label: "Qwen Code",
    cmd: process.env.QWEN_CMD || "qwen --yolo",
    // Qwen Code: `--continue` resumes the most recent session; `--yolo`
    // auto-approves every tool call szo the pipeline doesn't stall on a
    // permission prompt. Reads skills from project-level .qwen/settings.json
    // (`skills.directories` → .claude/skills) and OpenAI-compatible env vars
    // (OPENAI_API_KEY / BASE_URL / MODEL).
    // enabledByDefault=false: disables Qwen so it doesn't show in the
    // sidebar/settings; enable it when needed via the ENABLE_QWEN=1 env var.
    enabledByDefault: true,
    resumeArgs: ["--continue"],
    stdinLaunch: true,
    waitReadyOnCreate: true,
    trustStatusFileOnly: true,
    configFile: "qwen-default.json",
    pauseKeys: [
      { keys: "\x1b", delay: 1000 }, //ESC1 exits the subagent
      { keys: "\x1b", delay: 50 },  // ESC2 exits the session
      { keys: "\x01", delay: 50 }, // Ctrl+A
      { keys: "\x0b"}, // Ctrl+K
    ],
  }
};
// Default agent: new sessions default to claude code, overridable via the DEFAULT_AGENT env var.
export const DEFAULT_AGENT = process.env.DEFAULT_AGENT || "claude";

// Each agent is enabled/disabled via the ENABLE_<ID> env var (e.g. ENABLE_QWEN=1/0);
// it is the authoritative switch. When unset, fall back to enabledByDefault in
// the AGENTS table (default true; qwen is false → off by default). The UI's
// agents.enabled whitelist (if set) narrows this further: both must hold to enable.
export function agentEnabledByDefault(id) {
  const v = process.env[`ENABLE_${String(id).toUpperCase()}`];
  if (v !== undefined && v !== "") {
    return !/^(0|false|no|off)$/i.test(String(v).trim());
  }
  return AGENTS[id]?.enabledByDefault !== false;
}

export function isAgentEnabled(id) {
  const globalConfig = getGlobalConfig();
  if (!AGENTS[id] || !agentEnabledByDefault(id)) return false;
  if (
    Array.isArray(globalConfig.enabledAgents) &&
    globalConfig.enabledAgents.length > 0
  ) {
    return globalConfig.enabledAgents.includes(id);
  }
  return true;
}

// Agents allowed to appear / be switched in settings (those the env var allows), independent of the UI whitelist.
export function configurableAgentIds() {
  return Object.keys(AGENTS).filter((id) => agentEnabledByDefault(id));
}

export function enabledAgentIds() {
  return Object.keys(AGENTS).filter((id) => isAgentEnabled(id));
}

export function resolveAgent(id) {
  // If an explicitly requested agent isn't enabled, fall back to the default (first enabled) agent.
  if (id && AGENTS[id] && isAgentEnabled(id)) return id;
  return enabledAgentIds()[0] || DEFAULT_AGENT;
}

// Build the env vars that should be injected into every PTY session so
// Claude Code / OpenCode CLIs can authenticate without the user having
// to run `claude login` separately. The precedence is:
//   1. explicit process env (highest — set by the operator on startup)
//   2. globalConfig (what the user typed in the settings modal)
// Only non-empty values are actually written into the final env.
//
// Supported keys:
//   ANTHROPIC_API_KEY    — the key; Claude Code sends it as an `x-api-key` header
//   ANTHROPIC_AUTH_TOKEN — the key; Claude Code sends it as an `Authorization: Bearer` header
//                          Note: Claude Code requires exactly one of the two; setting both
//                          triggers an "auth may not work as expected" warning. We actively
//                          match the variable name already used in ~/.claude/settings.json so
//                          we don't inject A while the global config has B — a conflict where
//                          the CLI sees both after merging.
//   ANTHROPIC_BASE_URL   — custom API endpoint (Claude Code honors it; OpenCode falls back to .claude/opencode.json)
//   ANTHROPIC_MODEL      — default model ID (Claude Code honors it; OpenCode falls back to .claude/opencode.json)

// Whether an API key for the corresponding vendor is currently configured
// (process env or globalConfig). Used by /api/agents availability checks —
// Claude Code only accepts Anthropic, OpenCode accepts either.
export function hasAnthropicConfig() {
  const globalConfig = getGlobalConfig();
  return Boolean(process.env.ANTHROPIC_API_KEY || globalConfig.anthropicApiKey);
}
export function hasOpenAIConfig() {
  const globalConfig = getGlobalConfig();
  return Boolean(process.env.OPENAI_API_KEY || globalConfig.openaiApiKey);
}

// Best-effort peek at ~/.claude/settings.json to see which Anthropic
// auth variable (if any) the user has configured globally. We pick
// the SAME variable name at injection time so the two never coexist
// as different keys — Claude Code merges env from both sources and
// warns whenever it sees both AUTH_TOKEN and API_KEY set.
//
// Returns:  "AUTH_TOKEN" | "API_KEY" | null
function detectGlobalClaudeAuthVar() {
  try {
    const file = path.join(os.homedir(), ".claude", "settings.json");
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    const env =
      parsed && parsed.env && typeof parsed.env === "object" ? parsed.env : {};
    if (typeof env.ANTHROPIC_AUTH_TOKEN === "string" && env.ANTHROPIC_AUTH_TOKEN)
      return "AUTH_TOKEN";
    if (typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY)
      return "API_KEY";
  } catch {
    // no global settings, unreadable, invalid JSON — fine, fall through
  }
  return null;
}

export function agentEnvOverrides() {
  const globalConfig = getGlobalConfig();
  const out = {};
  const baseUrl =
    process.env.ANTHROPIC_BASE_URL || globalConfig.anthropicBaseUrl || "";
  const model = process.env.ANTHROPIC_MODEL || globalConfig.anthropicModel || "";
  const apiKey =
    process.env.ANTHROPIC_API_KEY || globalConfig.anthropicApiKey || "";
  if (baseUrl) out.ANTHROPIC_BASE_URL = baseUrl;
  if (model) out.ANTHROPIC_MODEL = model;

  // We ONLY set one of the two auth env vars — Claude Code refuses to
  // pick a lane when both are set. Priority for choosing which one:
  //   1. Shell env exported by the operator wins (explicit override).
  //   2. Match whichever the user configured in ~/.claude/settings.json
  //      so the two sources use the SAME variable name and don't
  //      collide as two different vars.
  //   3. Fall back to base-URL heuristic (official Anthropic → API_KEY,
  //      everything else → AUTH_TOKEN).
  if (apiKey) {
    const shellHasKey = Boolean(process.env.ANTHROPIC_API_KEY);
    const shellHasToken = Boolean(process.env.ANTHROPIC_AUTH_TOKEN);
    if (shellHasToken && !shellHasKey) {
      out.ANTHROPIC_AUTH_TOKEN = process.env.ANTHROPIC_AUTH_TOKEN;
    } else if (shellHasKey && !shellHasToken) {
      out.ANTHROPIC_API_KEY = apiKey;
    } else {
      const globalVar = detectGlobalClaudeAuthVar();
      let useToken;
      if (globalVar === "AUTH_TOKEN") useToken = true;
      else if (globalVar === "API_KEY") useToken = false;
      else {
        const isOfficial =
          !baseUrl ||
          /(^|\/\/)([\w-]+\.)?anthropic\.com(\/|$)/i.test(baseUrl);
        useToken = !isOfficial;
      }
      if (useToken) out.ANTHROPIC_AUTH_TOKEN = apiKey;
      else out.ANTHROPIC_API_KEY = apiKey;
    }
  }
  return out;
}

// Build the OpenCode config object (permission defaults + provider/model)
// without serializing it. Used by writeProjectOpencodeSettings().
//
// Third-party gateways (aliyun / volcengine / 302.AI / MegaLLM …) often
// expose a *different* model id than the official Anthropic list that
// OpenCode picks up from models.dev. When that happens OpenCode's model
// picker won't include the id at all, so we have to register it under
// `provider.anthropic.models.<id>` — that's the official escape hatch
// documented in the OpenCode providers guide.
function buildOpencodeConfig() {
  const globalConfig = getGlobalConfig();
  // Permission defaults from opencode-default.json. These are always
  // included so OpenCode never denies access to local directories.
  const cfg = { ...loadOpencodeDefaultTemplate() };

  const hasAnth = hasAnthropicConfig();
  const hasOpenAI = hasOpenAIConfig();

  if (hasAnth) {
    const apiKey =
      process.env.ANTHROPIC_API_KEY || globalConfig.anthropicApiKey || "";
    const baseUrl =
      process.env.ANTHROPIC_BASE_URL || globalConfig.anthropicBaseUrl || "";
    const rawModel =
      process.env.ANTHROPIC_MODEL || globalConfig.anthropicModel || "";
    // Strip any leading `anthropic/` so we always have the bare id to
    // register in the models map, then re-add the prefix for the
    // top-level `model` field.
    const bareModel = rawModel.replace(/^anthropic\//, "");

    const anthropicOpts = {};
    if (apiKey) anthropicOpts.apiKey = apiKey;
    if (baseUrl) {
      // The @ai-sdk/anthropic provider that OpenCode uses expects the
      // baseURL to already include `/v1` (its default is
      // https://api.anthropic.com/v1) and only appends `/messages`. But
      // Claude Code's own CLI uses just the host+path (e.g.
      // https://ark.cn-beijing.volces.com/api/coding) and adds `/v1/messages`
      // itself. Since the settings modal is shared between both agents,
      // the value the user typed is the Claude-Code-style one — so
      // auto-append `/v1` here for OpenCode so both agents can share the
      // same base URL and still hit the right endpoint.
      const trimmed = trimTrailingChars(baseUrl, "/");
      const alreadyHasV1 = /\/v\d+$/.test(trimmed);
      anthropicOpts.baseURL = alreadyHasV1 ? trimmed : `${trimmed}/v1`;
    }
    // Many Chinese-domestic Anthropic-compatible gateways (Volcengine Ark
    // / aliyun bailian / 302.AI / MegaLLM …) expect `Authorization:
    // Bearer <key>` instead of Anthropic's native `x-api-key` header, and
    // reject the request with an AK/SK error when only x-api-key is sent.
    // The @ai-sdk/anthropic provider forwards anything in `headers` on
    // top of the built-in auth header, so sending both is the reliable
    // fix — official api.anthropic.com just ignores the extra Bearer
    // header, third-party gateways use it.
    if (apiKey) {
      anthropicOpts.headers = { Authorization: `Bearer ${apiKey}` };
    }

    const providerEntry = {};
    if (Object.keys(anthropicOpts).length > 0)
      providerEntry.options = anthropicOpts;
    if (bareModel) {
      // Register the user-supplied model id so OpenCode's picker /
      // resolver accepts it even when models.dev doesn't know about it
      // (common with proxies that expose renamed / whitelisted models).
      providerEntry.models = {
        [bareModel]: { name: bareModel },
      };
      cfg.model = `anthropic/${bareModel}`;
    }
    if (Object.keys(providerEntry).length > 0) {
      cfg.provider = { anthropic: providerEntry };
    }
    return cfg;
  }

  if (hasOpenAI) {
    const apiKey =
      process.env.OPENAI_API_KEY || globalConfig.openaiApiKey || "";
    const rawBase =
      process.env.OPENAI_BASE_URL || globalConfig.openaiBaseUrl || "";
    const rawModel =
      process.env.OPENAI_MODEL || globalConfig.openaiModel || "";
    // Strip any leading `openai/` prefix so we get the bare model id for the
    // models registration; the top-level `model` field re-adds the prefix.
    const bareModel = rawModel.replace(/^openai\//, "");

    // baseURL: honor the user's value if set, otherwise fall back to the official
    // https://api.openai.com/v1. Like the Anthropic branch, we append /vN when omitted.
    let baseURL;
    if (rawBase) {
      const trimmed = trimTrailingChars(rawBase, "/");
      const alreadyHasV = /\/v\d+$/.test(trimmed);
      baseURL = alreadyHasV ? trimmed : `${trimmed}/v1`;
    } else {
      baseURL = "https://api.openai.com/v1";
    }

    const openaiOpts = {
      apiKey,
      baseURL,
    };

    const providerEntry = { options: openaiOpts };
    if (bareModel) {
      providerEntry.models = {
        [bareModel]: { name: bareModel },
      };
      cfg.model = `openai/${bareModel}`;
    }
    cfg.provider = { openai: providerEntry };
    return cfg;
  }

  // No provider configured — return just the permission defaults so
  // OpenCode still respects our allow-list instead of denying access.
  return cfg;
}

// Write / refresh the project-local OpenCode config at
// .claude/opencode.json. OpenCode discovers configs by traversing up
// from cwd, so a config nested under .claude/ would not normally be
// read; we point OPENCODE_CONFIG at this file to make it authoritative.
export function writeProjectOpencodeSettings(projectDir) {
  const dir = path.join(projectDir, ".claude");
  const file = path.join(dir, "opencode.json");
  fs.mkdirSync(dir, { recursive: true });

  const cfg = buildOpencodeConfig();
  cfg.permission = cfg.permission || {};
  const external = { ...(cfg.permission.external_directory || {}) };

  // Allow OpenCode to touch paths outside the project root (skills
  // directory and the resolved project path when it is a symlink).
  const extras = new Set();
  extras.add(SKILLS_DIR);
  try {
    extras.add(fs.realpathSync(SKILLS_DIR));
  } catch { /* ignore */ }
  extras.add(projectDir);
  try {
    extras.add(fs.realpathSync(projectDir));
  } catch { /* ignore */ }

  for (const p of extras) {
    external[`${p}/**`] = "allow";
  }
  cfg.permission.external_directory = external;

  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), "utf8");
  return file;
}

// Build the per-project Kimi Code config.toml and write it to
// <project>/.kimi-code/config.toml. Unlike Qwen/Claude, Kimi Code reads
// credentials ONLY from config.toml (never from shell env), so we mirror the
// global openai / anthropic provider config into a provider + model alias,
// and set permission defaults so the pipeline runs unattended without
// approval prompts.
export function writeProjectKimiConfig(projectDir) {
  // Keep everything under the project's .claude/ dir (same as opencode's
  // .claude/opencode.json) so we don't drop a second hidden dir into the
  // project root. Kimi Code reads config.toml + workspace-trust from
  // KIMI_CODE_HOME, which we point here per-project.
  const dir = path.join(projectDir, ".claude", "kimi-code");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.toml"), buildKimiConfig(), "utf8");
  // Pre-trust the workspace so Kimi Code never shows the "Trust this folder?"
  // prompt for project-level MCP servers (.mcp.json). The trust doc lives at
  // <KIMI_CODE_HOME>/workspace-trust/<workdir-key> (Kimi's own layout).
  writeKimiWorkspaceTrust(dir, projectDir);
  return dir;
}

// Replicate Kimi Code's `encodeWorkDirKey`: `wd_<slug>_<sha256(path) hex[:12]>`,
// where slug is the lowercased basename with non-[a-z0-9._-] runs collapsed to
// "-" and trimmed, capped at 40 chars. Must match the CLI exactly or the
// pre-written trust doc won't be found.
function kimiWorkDirKey(workDir) {
  const normalized = path.resolve(workDir);
  const slug = path
    .basename(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  const slug40 = trimEdgeChars(slug, "-").slice(0, 40);
  const trimmedSlug = trimEdgeChars(slug40, "-");
  const hash = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 12);
  return `wd_${trimmedSlug}_${hash}`;
}

// Pre-write Kimi Code's workspace-trust doc under <kimiHome>/workspace-trust/.
// The PTY is spawned with cwd = the workspace symlink, but Linux getcwd()
// resolves the symlink, so Kimi sees and keys the trust by the REAL path —
// a single entry is enough (verified against Kimi's own trust files).
function writeKimiWorkspaceTrust(kimiHome, projectDir) {
  const scopeDir = path.join(kimiHome, "workspace-trust");
  fs.mkdirSync(scopeDir, { recursive: true });
  let real = projectDir;
  try {
    real = fs.realpathSync(projectDir);
  } catch {
    // best-effort; fall back to the literal path
  }
  const file = path.join(scopeDir, kimiWorkDirKey(real));
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({ root: real, trustedAt: Date.now() }),
      "utf8"
    );
  } catch (e) {
    console.warn("write kimi workspace trust failed:", e.message);
  }
}

// Qwen Code 0.21.x reads skills only from .qwen/.agents dirs (it does NOT scan
// .claude/skills). To keep every agent on the same unified skill directory, we
// write a per-project .qwen/settings.json that (a) layers the
// agents/qwen-default.json template (approval mode, permissions, misc toggles)
// under any user-edited values — same merge rules as Claude — and (b) points
// `settings.skills.directories` at the project's .claude/skills.
export function writeProjectQwenConfig(projectDir) {
  const dir = path.join(projectDir, ".qwen");
  fs.mkdirSync(dir, { recursive: true });
  const settingsPath = path.join(dir, "settings.json");
  let existing = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    // start fresh
  }
  const cfg = mergeClaudeSettings(loadQwenDefaultTemplate(), existing);
  const skillsDir = path.join(projectDir, ".claude", "skills");
  const dirs = Array.isArray(cfg.skills?.directories)
    ? cfg.skills.directories.filter((d) => typeof d === "string")
    : [];
  if (!dirs.includes(skillsDir)) dirs.push(skillsDir);
  cfg.skills = {
    ...(cfg.skills && typeof cfg.skills === "object" && !Array.isArray(cfg.skills)
      ? cfg.skills
      : {}),
    directories: dirs,
  };
  fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2), "utf8");
}

// Minimal TOML escaping for basic strings (backslash + double quote).
function tomlEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// Prefer the OpenAI-compatible provider (like Qwen), else fall back to
// Anthropic — same precedence as the per-session env injection for qwen.
function buildKimiConfig() {
  const globalConfig = getGlobalConfig();
  const oaiKey =
    process.env.OPENAI_API_KEY || globalConfig.openaiApiKey || "";
  const oaiBase =
    process.env.OPENAI_BASE_URL || globalConfig.openaiBaseUrl || "";
  const oaiModel =
    process.env.OPENAI_MODEL || globalConfig.openaiModel || "";
  const anthKey =
    process.env.ANTHROPIC_API_KEY || globalConfig.anthropicApiKey || "";
  const anthBase =
    process.env.ANTHROPIC_BASE_URL || globalConfig.anthropicBaseUrl || "";
  const anthModel =
    process.env.ANTHROPIC_MODEL || globalConfig.anthropicModel || "";

  let providerName = null;
  let providerType = "";
  let providerKey = "";
  let providerBase = "";
  let model = "";
  if (oaiKey) {
    providerName = "kimi-oai";
    providerType = "openai";
    providerKey = oaiKey;
    providerBase = oaiBase;
    model = oaiModel.replace(/^openai\//, "");
  } else if (anthKey) {
    providerName = "kimi-anth";
    providerType = "anthropic";
    providerKey = anthKey;
    providerBase = anthBase;
    model = anthModel.replace(/^anthropic\//, "");
  }

  // Start from the default template (agents/kimi-default.toml), which
  // carries the permission mode / plan mode / telemetry / tool allow rules.
  let cfg = loadKimiDefaultTemplate();

  // Fill in the server-side skills dir placeholder so the pipeline skills are
  // always discoverable regardless of symlink / .git resolution.
  try {
    cfg = cfg.replace(/__SKILLS_DIR__/g, tomlEscape(SKILLS_DIR));
  } catch {
    // best-effort
  }

  // If the template is missing (deleted / unreadable), fall back to a minimal
  // config so an unattended pipeline session still runs in auto mode.
  if (!cfg.trim()) {
    cfg = [
      'default_permission_mode = "auto"',
      "default_plan_mode = false",
      "merge_all_available_skills = true",
      "telemetry = false",
      `extra_skill_dirs = ["${tomlEscape(SKILLS_DIR)}"]`,
    ].join("\n");
  }

  if (providerName && model) {
    // Provider + model tables are appended AFTER the template: in TOML a
    // `[table]` header re-opens a named table, so this stays valid even
    // after the `[[permission.rules]]` array at the end of the template.
    cfg += `\n[providers."${providerName}"]\n`;
    cfg += `type = "${providerType}"\n`;
    cfg += `api_key = "${tomlEscape(providerKey)}"\n`;
    if (providerBase) cfg += `base_url = "${tomlEscape(providerBase)}"\n`;
    cfg += `\n[models."kimi-model"]\n`;
    cfg += `provider = "${providerName}"\n`;
    cfg += `model = "${tomlEscape(model)}"\n`;
    cfg += "max_context_size = 262144\n";
  } else {
    // No provider configured — drop the default_model reference so the config
    // stays valid (its model alias points to nothing).
    cfg = cfg
      .replace(/^default_model = .*$/m, "")
      .replace(/\n{3,}/g, "\n\n");
  }

  return cfg.trim() + "\n";
}

// Default template for each project's `.claude/settings.json`. Lives in
// `agents/claude-default.json` so it can be tweaked without
// touching code — the file uses the exact same schema as Claude Code's
// own settings.json, so anything the CLI understands (permissions,
// hooks, MCP servers, model settings, statusLine, …) can be put here
// and will flow into every project.
//
// Merge rules (see writeProjectClaudeSettings):
//   - The user's on-disk project settings.json ALWAYS wins on scalar
//     values (numbers/strings/booleans) — the defaults just fill in
//     fields the user hasn't set yet.
//   - For arrays that behave like allow-lists (`permissions.allow`,
//     `permissions.deny`, `permissions.ask`) we UNION defaults + user
//     entries so users can add extras without losing our safe defaults.
//   - Objects are merged shallowly so e.g. `permissions.additionalDirectories`
//     from the user is preserved even if we add `permissions.allow`.
//   - Fields WE manage (`env` ANTHROPIC_* keys) are always
//     overwritten last so Anthropic config edits in the global settings
//     modal take effect on the next session.
// Each agent's default config template lives in <repo>/agents under the
// `configFile` name declared in the AGENTS table (JSON for
// claude/opencode/qwen, TOML for kimi), so they can be tweaked without
// touching code.
const AGENTS_DIR =
  process.env.AGENTS_DIR || path.resolve(__dirname, "../../agents");
function agentDefaultConfigFile(id) {
  const name = AGENTS[id]?.configFile;
  return name ? path.join(AGENTS_DIR, name) : null;
}

function loadClaudeDefaultTemplate() {
  try {
    const raw = fs.readFileSync(agentDefaultConfigFile("claude"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (e) {
    console.warn("load claude-default.json failed:", e.message);
  }
  return {};
}

// Default template for OpenCode's inline opencode.json. Provides
// permission defaults so `opencode --auto` never denies access to
// local directories. The file uses the same schema as OpenCode's
// opencode.json — edit it to adjust default permissions without
// touching code.
function loadOpencodeDefaultTemplate() {
  try {
    const raw = fs.readFileSync(agentDefaultConfigFile("opencode"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (e) {
    console.warn("load opencode-default.json failed:", e.message);
  }
  return {};
}

// Default template for Kimi Code's per-project config.toml (see
// buildKimiConfig). Contains the static scalars + permission rules; the
// `__SKILLS_DIR__` placeholder and provider/model tables are injected at
// session creation.
function loadKimiDefaultTemplate() {
  try {
    return fs.readFileSync(agentDefaultConfigFile("kimi"), "utf8");
  } catch (e) {
    console.warn("load kimi-default.toml failed:", e.message);
    return "";
  }
}

// Default template for Qwen Code's project-level `.qwen/settings.json`
// (see writeProjectQwenConfig). Same schema as Qwen Code's own settings.json
// — approval mode, permissions, misc toggles. The per-project
// `skills.directories` entry is injected in code.
function loadQwenDefaultTemplate() {
  try {
    const raw = fs.readFileSync(agentDefaultConfigFile("qwen"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (e) {
    console.warn("load qwen-default.json failed:", e.message);
  }
  return {};
}

// Merge the `defaults` template into `user` settings following the
// rules above. Returns a new object; neither input is mutated.
function mergeClaudeSettings(defaults, user) {
  const out = { ...user };
  for (const [key, defVal] of Object.entries(defaults)) {
    const userVal = user[key];
    if (userVal === undefined) {
      // User hasn't set anything — take the default as-is (deep clone
      // so subsequent mutations on `out` don't leak into the template
      // cache on repeat reads).
      out[key] = JSON.parse(JSON.stringify(defVal));
      continue;
    }
    // Both sides are plain objects → shallow-merge, with special-case
    // union for the well-known allow-list arrays inside `permissions`.
    if (
      defVal &&
      typeof defVal === "object" &&
      !Array.isArray(defVal) &&
      userVal &&
      typeof userVal === "object" &&
      !Array.isArray(userVal)
    ) {
      const merged = { ...userVal };
      for (const [subKey, subDefVal] of Object.entries(defVal)) {
        const subUserVal = userVal[subKey];
        if (
          Array.isArray(subDefVal) &&
          Array.isArray(subUserVal) &&
          (subKey === "allow" || subKey === "deny" || subKey === "ask")
        ) {
          merged[subKey] = Array.from(new Set([...subUserVal, ...subDefVal]));
        } else if (subUserVal === undefined) {
          merged[subKey] = JSON.parse(JSON.stringify(subDefVal));
        }
      }
      out[key] = merged;
      continue;
    }
    // Anything else: user wins, defaults are only a fallback.
  }
  return out;
}

// Write / refresh the project-local Claude Code config. We use this
// file ONLY to seed a per-project `permissions.allow` list so the CLI
// stops asking to run safe read-only commands. Anthropic auth/model
// config is injected via environment variables at PTY spawn time
// instead — keeping API keys out of the project's on-disk files is
// safer (no accidental commits, no cross-project leakage).
//
// Layout:
//   .claude/settings.json        — team-shared. Not written by us at
//                                  all. If earlier versions of this
//                                  tool put `env` / `permissions` /
//                                  `_managed` in here, we clean those
//                                  fields out (but preserve the rest).
//
//   .claude/settings.local.json  — user-local, gitignored by default.
//                                  We put the merged `permissions`
//                                  block here so Claude Code v2.1+
//                                  doesn't show the "This folder
//                                  pre-approves N permissions" trust
//                                  prompt (that prompt only fires for
//                                  the shared settings.json).
export async function writeProjectClaudeSettings(projectDir) {
  try {
    const dir = path.join(projectDir, ".claude");
    const sharedFile = path.join(dir, "settings.json");
    const localFile = path.join(dir, "settings.local.json");
    await fsp.mkdir(dir, { recursive: true });

    // Read both files so we can preserve anything the user has hand-
    // edited (hooks, extra permissions, custom fields).
    async function readJson(p) {
      try {
        const raw = await fsp.readFile(p, "utf8");
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {};
      } catch {
        return {};
      }
    }
    const existingShared = await readJson(sharedFile);
    const existingLocal = await readJson(localFile);

    // Layer defaults under existing user data. User values always win;
    // `permissions.allow / deny / ask` arrays get unioned.
    const withDefaults = mergeClaudeSettings(
      loadClaudeDefaultTemplate(),
      existingShared
    );

    // Split off `permissions` — it goes to settings.local.json.
    // Anything else in claude-default.json (hooks, MCP servers, custom
    // fields …) belongs in the shared file.
    const { permissions: defaultPerms, ...sharedRest } = withDefaults;

    const shared = { ...sharedRest };

    // Strip all four managed ANTHROPIC_* keys from `env`. We do NOT
    // write auth config to settings.json — it comes from process.env
    // at PTY spawn (see createSession). Unrelated user env vars stay.
    if (shared.env && typeof shared.env === "object") {
      delete shared.env.ANTHROPIC_API_KEY;
      delete shared.env.ANTHROPIC_AUTH_TOKEN;
      delete shared.env.ANTHROPIC_BASE_URL;
      delete shared.env.ANTHROPIC_MODEL;
      if (Object.keys(shared.env).length === 0) delete shared.env;
    }

    // Only write the shared file when there's something meaningful in
    // it (e.g. user-defined hooks). Skipping the write avoids leaving
    // behind an empty {} in projects that don't need shared config.
    if (Object.keys(shared).length > 0) {
      await fsp.writeFile(
        sharedFile,
        JSON.stringify(shared, null, 2),
        "utf8"
      );
    }

    // Build the local file: merge default `permissions` on top of
    // whatever the user already had.
    const local = { ...existingLocal };
    if (defaultPerms && typeof defaultPerms === "object") {
      const merged = mergeClaudeSettings(
        { permissions: defaultPerms },
        existingLocal
      );
      if (merged.permissions) local.permissions = merged.permissions;
    }

    // Claude Code only matches `Edit(...)` / `Read(...)` as file-permission path rules;
    // aliases like `Write(**)` / `MultiEdit(**)` / `Glob(**)` / `Grep(**)` print an
    // "is not matched by file permission checks" warning at startup and do nothing (the
    // Read / Edit meta-rules already cover all read/write tools). We strip them before
    // writing so old unioned-in rules from historical projects are cleaned up next write.
    if (local.permissions && Array.isArray(local.permissions.allow)) {
      const DEPRECATED_PATH_RULE =
        /^(Write|MultiEdit|Glob|Grep|NotebookEdit|WriteFile|EditFile|ReadFile|SearchFiles|FindFiles|ListFiles|ListDirectory)\(/;
      local.permissions.allow = local.permissions.allow.filter(
        (r) => !(typeof r === "string" && DEPRECATED_PATH_RULE.test(r))
      );
    }

    // Inject the absolute SKILLS_DIR into permissions.additionalDirectories
    // so Claude Code sub-agents can read `skills/<name>/…` without a
    // per-file cross-directory prompt. `Read(**)` in `allow` is only
    // resolved relative to the project root and would not cover the
    // symlinked skill directories on their real paths.
    //
    // Also inject the project's real path (resolved through any symlink
    // used when importing the project into WORKSPACE_ROOT). Claude Code
    // resolves symlinks internally before checking permissions, so if
    // the project directory is a symlink pointing at `/somewhere/else`,
    // it will complain about "cross-directory read" for every file
    // access. Adding the resolved path here fixes that.
    if (local.permissions && typeof local.permissions === "object") {
      const cur = Array.isArray(local.permissions.additionalDirectories)
        ? local.permissions.additionalDirectories.slice()
        : [];
      const extras = new Set(cur);
      extras.add(SKILLS_DIR);
      try {
        const realSkills = await fsp.realpath(SKILLS_DIR);
        extras.add(realSkills);
      } catch { /* ignore */ }
      try {
        const realProject = await fsp.realpath(projectDir);
        extras.add(projectDir);
        extras.add(realProject);
      } catch {
        extras.add(projectDir);
      }
      local.permissions.additionalDirectories = Array.from(extras);
    }

    // Only write settings.local.json when we actually have something
    // to put in it — avoid creating an empty {} file for no reason.
    if (Object.keys(local).length > 0) {
      await fsp.writeFile(localFile, JSON.stringify(local, null, 2), "utf8");
    }
  } catch (e) {
    console.warn("write .claude/settings*.json failed:", e.message);
  }
}

// Pre-approve the project directory in `~/.claude.json` so Claude Code
// doesn't pop its per-folder trust dialog on the first launch. Users
// import projects into our workspace intentionally (git clone / zip
// upload / local symlink), so treating them as trusted is a reasonable
// default. We keep this narrow: only flip `hasTrustDialogAccepted` for
// this one path and leave every other project entry / global setting
// untouched.
export async function markProjectTrustedForClaude(projectDir) {
  try {
    const homeFile = path.join(os.homedir(), ".claude.json");
    let existing = {};
    try {
      const raw = await fsp.readFile(homeFile, "utf8");
      existing = JSON.parse(raw);
      if (!existing || typeof existing !== "object") existing = {};
    } catch {
      existing = {};
    }
    const projects =
      existing.projects && typeof existing.projects === "object"
        ? existing.projects
        : {};
    // Claude Code keys projects by the absolute path it sees at launch.
    // We spawn the PTY with `cwd` set to `projectDir` (the workspace
    // symlink), but newer Claude Code versions resolve symlinks and look
    // up the REAL path when deciding whether to show the trust dialog.
    // Mark both paths so the dialog doesn't pop regardless of which one
    // the CLI checks.
    const paths = new Set([projectDir]);
    try {
      paths.add(await fsp.realpath(projectDir));
    } catch {
      // best-effort; keep just the literal path
    }
    let changed = false;
    for (const p of paths) {
      const entry =
        projects[p] && typeof projects[p] === "object" ? projects[p] : {};
      if (entry.hasTrustDialogAccepted === true) continue; // already trusted
      entry.hasTrustDialogAccepted = true;
      projects[p] = entry;
      changed = true;
    }
    if (changed) {
      existing.projects = projects;
      await fsp.writeFile(homeFile, JSON.stringify(existing, null, 2), "utf8");
    }
  } catch (e) {
    console.warn("mark project trusted in ~/.claude.json failed:", e.message);
  }
}

// --- Session / PTY management ---
// Sessions persist per project name; the scrollback buffer lets reconnecting clients replay the conversation.
const SCROLLBACK_LIMIT = 200 * 1024; // ~200KB per session (in-memory replay)
const IDLE_REAP_MS = 30 * 60 * 1000; // reap PTY when idle > 30min with no clients
// How long after a freshly spawned (stdin-launched, e.g. opencode) session
// we ignore output as the startup-script echo. The CLI's real TUI paint —
// which is what marks the session as ready to accept a prompt — arrives
// after this window.
const OPENCODE_ECHO_GRACE_MS = 1500;
// Upper bound for waiting on a brand-new opencode session to become ready
// before dispatching a pipeline prompt. We wait for the TUI to actually
// paint (ready flag) rather than sleeping a fixed duration, so fast machines
// are not penalized and slow ones are not under-waited.
const OPENCODE_READY_TIMEOUT_MS = 10000;
export const sessions = new Map(); // name -> { pty, cwd, buffer, clients:Set<ws>, cols, rows }
// SessionKeys that just went through a user-initiated reset. The next
// createSession() for one of these keys will launch the CLI *without*
// the resume flag (e.g. `-c`), so the user actually gets a fresh
// conversation. It's cleared on consumption — so once a fresh PTY is
// running, the very next reconnect goes back to the default (resume).
const freshLaunchOnce = new Set();

// The DEC private modes (`ESC [ ? N h/l`) we need to restore during replay:
//   1049 — alt-screen (TUI full-screen canvas)
//   1000/1002/1003/1006/1015/1005 — mouse event reporting modes
//   2004 — bracketed paste
//   25   — cursor visible
//   1004 — focus in/out
// These sequences decide whether xterm forwards wheel / click / paste events
// to the PTY. session.buffer is a fixed-size ring window, so as a session runs
// long these enable sequences scroll out and get lost; after a frontend refresh
// and replay the terminal stays in normal-screen / no-mouse-tracking state, so
// a TUI like OpenCode (mouse scroll on by default) can't scroll. So when appending
// to the buffer we also scan DECSET/DECRST, record the latest state in session.modes,
// and on replay restore those modes first, then feed the buffer to the client.
const TRACKED_MODES = new Set([
  25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1049, 2004,
]);
// ESC is concatenated at runtime; a literal or a RegExp string holding the
// escaped byte is flagged by S6324 (see ESC definition near the top).
const DECSET_RE = new RegExp(ESC + "\\[\\?([0-9;]+)([hl])", "g");

function trackModes(session, chunk) {
  DECSET_RE.lastIndex = 0;
  let m;
  while ((m = DECSET_RE.exec(chunk)) !== null) {
    const on = m[2] === "h";
    for (const p of m[1].split(";")) {
      const n = Number(p);
      if (!TRACKED_MODES.has(n)) continue;
      if (on) session.modes.add(n);
      else session.modes.delete(n);
    }
  }
}

function buildModePrefix(session) {
  if (!session.modes || session.modes.size === 0) return "";
  const nums = [...session.modes].sort((a, b) => a - b).join(";");
  return `\x1b[?${nums}h`;
}

function appendBuffer(session, chunk) {
  trackModes(session, chunk);
  // TUIs (Claude Code / OpenCode / vim …) render as a stream of frame
  // diffs. When the ring buffer truncates in the middle of that stream
  // a client that reconnects sees half a frame — stray characters like
  // ";2" get stuck near the top-left because the CSI escape they were
  // part of got cut off.
  //
  // Fortunately these TUIs periodically emit an "erase whole display"
  // escape (CSI 2J / CSI 3J) before a full repaint. That's a natural
  // frame boundary: everything before it is stale and safe to drop,
  // and everything after is a complete frame's worth of output.
  //
  // So: if the incoming chunk contains one or more full-clears, reset
  // the buffer to the last one we saw plus the tail of the chunk. This
  // keeps the buffer bounded in practice and — crucially — guarantees
  // replay always starts at a complete-frame boundary, not mid-CSI.
  // ESC concatenated at runtime (S6324, see ESC definition near the top).
  const FRAME_BOUNDARY_RE = new RegExp(ESC + "\\[[23]J", "g");
  let lastBoundary = -1;
  let m;
  while ((m = FRAME_BOUNDARY_RE.exec(chunk)) !== null) {
    lastBoundary = m.index;
  }
  if (lastBoundary !== -1) {
    session.buffer = chunk.slice(lastBoundary);
  } else {
    session.buffer += chunk;
  }
  if (session.buffer.length > SCROLLBACK_LIMIT) {
    // Fallback truncation for long-running normal-screen sessions
    // (bare bash, no periodic full-clear). Align the cut to the next
    // ESC we can find so we at least don't stop in the middle of a
    // CSI parameter list. TUIs almost never hit this branch — their
    // frame-boundary reset above keeps them well under the limit.
    let cut = session.buffer.length - SCROLLBACK_LIMIT;
    const searchEnd = Math.min(cut + 4096, session.buffer.length);
    const esc = session.buffer.indexOf("\x1b", cut);
    if (esc !== -1 && esc <= searchEnd) cut = esc;
    session.buffer = session.buffer.slice(cut);
  }
}

// Pick the login shell that hosts the agent CLI. The startup script is POSIX
// sh, so Windows needs a real bash (Git Bash / MSYS2). process.env.SHELL is
// normally unset there, so prefer the well-known Git-for-Windows install
// locations, then scan PATH. C:\Windows\System32\bash.exe is skipped: it's the
// WSL distributor launcher, which is useless (and can error out) unless a WSL
// distro is installed, and even then it spawns a Linux shell that breaks the
// Windows-path working directory. Returns null when no usable bash is found.
function resolveShell() {
  if (process.env.SHELL) return process.env.SHELL;
  if (process.platform !== "win32") return "/bin/bash";
  const candidates = [
    process.env.ProgramFiles &&
      path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe"),
    process.env["ProgramFiles(x86)"] &&
      path.join(process.env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
    process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const normalized = dir.toLowerCase();
    if (normalized.includes("system32") || normalized.includes("syswow64")) {
      continue; // WSL launcher, not a real bash
    }
    const cand = path.join(dir, "bash.exe");
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function createSession(sessionKey, name, cwd, agent, initialSize = null) {
  const agentCfg = AGENTS[agent];
  const AGENT_CMD = agentCfg.cmd;
  const RESUME_ARGS = agentCfg.resumeArgs.join(" ");
  const shell = resolveShell();
  // A missing bash is an environment problem, not a temporary spawn error —
  // short-circuit with a clear message instead of letting node-pty throw an
  // opaque "File not found" that crashes the whole process (the error is
  // uncaught when raised from the WebSocket connection handler).
  if (!shell) {
    throw new Error(
      `找不到可用的 bash 来启动 ${agent} 会话${process.platform === "win32" ? "（请安装 Git for Windows）" : ""}`
    );
  }
  // Terminal geometry used for the initial PTY spawn. When we're
  // transparently relaunching a session (e.g. after the "no prior
  // conversation" error) the caller passes the client's real cols/rows
  // so the CLI's very first paint fits the viewport — otherwise TUIs
  // like OpenCode misplace their input box until the next resize event.
  const startCols = initialSize?.cols || 120;
  const startRows = initialSize?.rows || 30;

  // Refresh the project-local Claude Code settings so ANTHROPIC_* is
  // pinned to whatever the user last saved in the global settings modal.
  // For OpenCode we write .claude/opencode.json and point OPENCODE_CONFIG
  // at it — its own auth model isn't affected by the "two vars set" problem.
  if (agent === "claude") {
    // fire-and-forget; if the write fails we log a warning but still
    // let the PTY start (the CLI will just fall back to its own login).
    writeProjectClaudeSettings(cwd);
    // Also pre-approve this directory so the trust dialog doesn't pop
    // on first launch — the user already trusts the project by virtue
    // of having imported it into our workspace.
    markProjectTrustedForClaude(cwd);
  }

  // By default we always try to resume the CLI's most recent
  // conversation (`claude -c` / `opencode -c`), falling back to a fresh
  // launch if the CLI has no prior session. The freshLaunchOnce set is
  // populated by the "reset" handler to force a truly-new conversation
  // for the very next attach; it is consumed here so subsequent
  // reconnects revert to the resume behavior.
  const forceFresh = freshLaunchOnce.delete(sessionKey);
  const wantResume = !forceFresh;

  // We use `exec` so that when the agent exits (for any reason — user
  // typed /exit, crash, network hiccup, etc.) the login shell exits too
  // instead of leaving the user at a bare host prompt. onExit will then
  // tear down the session and the client will see the shell terminate.
  const agentExec = wantResume
    ? `exec ${AGENT_CMD} ${RESUME_ARGS}`
    : `exec ${AGENT_CMD}`;

  // The startup script is either passed as `sh -l -c "..."` (silent —
  // the command line itself is never echoed to the tty), or written
  // into the shell's stdin AFTER spawn. In the stdin path an interactive
  // login shell echoes the script back to the tty, so we prepend a
  // screen-clear (`printf '\033[2J\033[H'`) that runs before `exec` and
  // wipes that echoed command line — the agent's TUI then paints on a
  // clean screen, same as the silent -c path.
  //
  // We prefer the -c path (cleaner), but TUI agents (OpenCode / Qwen Code /
  // Kimi Code) start drawing their UI immediately after exec, before xterm
  // has finished measuring its cell size / falling back to the CJK font.
  // When the first paint contains CJK, xterm 5.x drops those <span>s from
  // the DOM and users see empty black cells (copy still works because the
  // buffer is intact). Feeding the command through stdin gives xterm an
  // extra ~50-100ms of quiet time to complete its measurement, so for those
  // agents we fall back to that path (claude keeps the silent -c path).
  const useStdinLaunch = !!agentCfg.stdinLaunch;
  // `\033` is ESC (octal): `\033[2J` clears the whole screen, `\033[H`
  // homes the cursor. In the JS string the backslashes are doubled so the
  // literal text `\033` reaches bash's printf, which turns it into ESC.
  const clearScreen = "printf '\\033[2J\\033[H'";
  const startupScript =
    `${useStdinLaunch ? `${clearScreen}; ` : ""}` +
    `if ! command -v ${AGENT_CMD} >/dev/null 2>&1; then ` +
    `  echo "[fatal] '${AGENT_CMD}' not found in PATH; closing session"; exit 1; ` +
    `fi; ` +
    `${agentExec}`;

  let pty;
  try {
    pty = ptySpawn(
      shell,
      useStdinLaunch ? ["-l"] : ["-l", "-c", startupScript],
      {
        name: "xterm-256color",
        cols: startCols,
        rows: startRows,
        cwd,
        env: (() => {
          const merged = {
            ...process.env,
            TERM: "xterm-256color",
          };
          // Always strip any ANTHROPIC_* the outer shell may have exported
          // so the injection below is the sole source of truth (avoids
          // Claude Code's "Both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY
          // set" warning, and prevents stale env from surviving a settings
          // change in the global config modal).
          delete merged.ANTHROPIC_API_KEY;
          delete merged.ANTHROPIC_AUTH_TOKEN;
          delete merged.ANTHROPIC_BASE_URL;
          delete merged.ANTHROPIC_MODEL;
          // Make sure a stale OPENCODE_CONFIG_CONTENT from the outer env does
          // not shadow the .claude/opencode.json we write below.
          delete merged.OPENCODE_CONFIG_CONTENT;
          // Inject the current global Anthropic config as env vars. For
          // Claude Code this replaces the earlier "write to
          // .claude/settings.json" path — keeping secrets out of the
          // project's on-disk files. `agentEnvOverrides()` already picks
          // exactly one of ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN based
          // on the base URL, so the two never coexist.
          Object.assign(merged, agentEnvOverrides());
          // User models on custom gateways (glm-5.2, qwen3.x, …) aren't in Claude
          // Code's known-model table. Newer versions then warn on every launch and
          // forcibly cap the context at the assumed 200k window — restore the old
          // "let the API decide" behavior.
          if (agent === "claude") {
            merged.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT = "1";
          }
          // OpenCode reads its config from .claude/opencode.json, which we
          // refresh with permission defaults and provider overrides on every
          // session start.
          if (agent === "opencode") {
            try {
              const opencodeConfigFile = writeProjectOpencodeSettings(cwd);
              merged.OPENCODE_CONFIG = opencodeConfigFile;
            } catch (e) {
              console.warn("write .claude/opencode.json failed:", e.message);
            }
          }

          // Per-project isolation for OpenCode's session storage. OpenCode
          // groups sessions by a slug that is derived from the git remote
          // URL, NOT from the on-disk path — so if the user duplicates a
          // project (`cp -r a b`) both copies share the same session store
          // and `-c` in either directory resumes the other's history.
          //
          // Fix: point XDG_DATA_HOME at a per-project directory so each
          // project gets its own `~/.local/share/opencode` equivalent
          // (auth.json / project/ / log/ …). We nest it under `.claude/`
          // so cleaning up that one folder wipes state for both agents.
          // Claude Code itself stores its own history under
          // `~/.claude/projects/<absolute-path>` and is already path-keyed,
          // so it isn't affected either way.
          if (agent === "opencode") {
            merged.XDG_DATA_HOME = path.join(cwd, ".claude", "opencode-data");
          }

          // Qwen Code natively supports both Anthropic and OpenAI-compatible
          // protocols. Prefer the global openai provider; clear the ANTHROPIC_*
          // injected above only when openai is set (so qwen doesn't ignore openai).
          // Otherwise keep ANTHROPIC_* so qwen uses the existing Anthropic endpoint.
          if (agent === "qwen") {
            const oaiKey =
              process.env.OPENAI_API_KEY || getGlobalConfig().openaiApiKey || "";
            if (oaiKey) {
              delete merged.ANTHROPIC_API_KEY;
              delete merged.ANTHROPIC_AUTH_TOKEN;
              delete merged.ANTHROPIC_BASE_URL;
              delete merged.ANTHROPIC_MODEL;
              const oaiBase =
                process.env.OPENAI_BASE_URL || getGlobalConfig().openaiBaseUrl || "";
              const oaiModel =
                process.env.OPENAI_MODEL || getGlobalConfig().openaiModel || "";
              merged.OPENAI_API_KEY = oaiKey;
              if (oaiBase) merged.OPENAI_BASE_URL = oaiBase;
              if (oaiModel) merged.OPENAI_MODEL = oaiModel;
            }
          }

          // Kimi Code reads credentials only from config.toml, so write a
          // per-project config (mirroring the global openai/anthropic provider,
          // permission defaults, and tool allow rules) and point KIMI_CODE_HOME
          // at it. This also gives per-project session isolation and keeps
          // telemetry off.
          if (agent === "kimi") {
            try {
              const kimiHome = writeProjectKimiConfig(cwd);
              merged.KIMI_CODE_HOME = kimiHome;
              merged.KIMI_DISABLE_TELEMETRY = "1";
            } catch (e) {
              console.warn("write .kimi-code/config.toml failed:", e.message);
            }
          }
          return merged;
        })(),
      }
    );
  } catch (err) {
    throw new Error(`启动 ${agent} 终端失败: ${err.message}`);
  }

  const session = {
    pty,
    cwd,
    agent,
    projectName: name,
    buffer: "", // in-memory ring buffer for this PTY's own output
    // Latest DEC private modes we care about (see TRACKED_MODES). Kept
    // in sync via trackModes() so replay can restore them even when the
    // original enable sequence has been scrolled out of `buffer`.
    modes: new Set(),
    clients: new Set(),
    cols: startCols,
    rows: startRows,
    startedAt: Date.now(),
    // Timestamp of the last PTY output. Used by the pipeline manager to
    // gate stage completion on session idleness (L3 check).
    lastOutputMs: Date.now(),
    // Readiness flag for freshly spawned sessions. For stdin-launched
    // agents (opencode) the startup script is echoed back immediately, so
    // we only treat the session as "ready" once output arrives after the
    // echo grace window — that is when the CLI's TUI has actually painted.
    ready: false,
    readyAfter: useStdinLaunch ? Date.now() + OPENCODE_ECHO_GRACE_MS : Date.now(),
  };
  sessions.set(sessionKey, session);
  console.log(
    `[mimic-refactorer] create agent session: ${sessionKey} ` +
      `(resume=${wantResume ? "yes" : "no"}, ${startCols}x${startRows})`
  );

  // For agents that need the stdin-launch path (opencode / qwen / kimi —
  // see the useStdinLaunch note above), feed the startup script into the
  // login shell now that the pty is up. The script itself starts with a
  // screen-clear, so the briefly-echoed command line is wiped before the
  // agent's TUI paints — the trade-off we accept for giving xterm enough
  // quiet time to finish measuring its cell size before CJK output starts
  // arriving.
  if (useStdinLaunch) {
    pty.write(`${startupScript}\r`);
  }

  pty.onData((data) => {
    appendBuffer(session, data);
    // Track when the session last produced output. The pipeline manager
    // uses this to know when Claude Code has gone quiet — a stage is
    // only considered "settled" (safe to mark passed based on its
    // artifact) if the session has been idle for a while.
    session.lastOutputMs = Date.now();
    // First real output after the echo window marks the session ready.
    if (!session.ready && Date.now() >= session.readyAfter) {
      session.ready = true;
    }
    for (const client of session.clients) {
      if (client.readyState === client.OPEN)
        client.send(JSON.stringify({ type: "data", data }));
    }
    // Detect the CLI's "no prior conversation" error message. When we
    // launch with `-c` and the CLI has never been used on this project
    // before, Claude Code (and OpenCode's --continue) exits immediately
    // after printing this line. We flag the session so onExit can
    // auto-relaunch without the resume flag — the user shouldn't need
    // to know about the two-step handshake, they just want a working
    // terminal.
    if (wantResume && !session.errorNoConversation) {
      // Only inspect the recent tail; the full buffer can be large and
      // the error line always shows up just before exit.
      const tail = session.buffer.slice(-2048);
      if (tail.includes("No conversation found to continue")) {
        session.errorNoConversation = true;
      }
    }
  });
  pty.onExit(({ exitCode }) => {
    // Mark the session as dead before it is removed from the map so that
    // dispatchPipelinePrompt can detect a disconnected agent (PTY exited but
    // the map entry not yet cleaned up) and recreate the session instead of
    // writing a prompt into a dead PTY.
    session.exited = true;
    // If this exit is the result of an explicit "reset" from a client,
    // hand control back to that client via reset-ack ONLY after the
    // process actually died — otherwise the client can reconnect faster
    // than the previous CLI (Claude Code / OpenCode) manages to release
    // its own session lock, and the fresh spawn ends up "black screen"
    // until the user resets a second time.
    if (session.resetPending) {
      session.resetPending = false;
      const rws = session.resetWs;
      session.resetWs = null;
      if (session.resetTimer) {
        clearTimeout(session.resetTimer);
        session.resetTimer = null;
      }
      sessions.delete(sessionKey);
      if (rws && rws.readyState === rws.OPEN) {
        try {
          rws.send(JSON.stringify({ type: "reset-ack" }));
        } catch {}
      }
      return;
    }
    // This session no longer owns its map key (killed via the API while a
    // replacement session took over the key, or the entry was deleted while
    // we were shutting down). Skip the exit broadcast and the map delete:
    // broadcasting "exit" here would trigger the frontend's auto-reconnect
    // cascade, and deleting would orphan the replacement session the browser
    // is attached to — its PTY stays alive but later pipeline dispatches
    // create a fresh hidden session, so prompts never show in the terminal.
    if (sessions.get(sessionKey) !== session) return;
    // "No conversation found to continue" recovery: we launched with
    // `-c`, the CLI immediately bailed. Transparently relaunch without
    // the resume flag and hand the existing clients over to the new
    // PTY — they'll see the terminal come alive without needing to
    // click "reset" manually.
    if (session.errorNoConversation) {
      const clients = session.clients;
      // Preserve the terminal geometry the client is currently rendering
      // — otherwise the fresh PTY starts at the createSession() default
      // (120x30) and stays that way until xterm happens to fire another
      // resize event (e.g. window / side-panel change). In practice
      // that manifested as line-wrapping / cursor errors that only
      // fixed themselves after the user switched projects and came back.
      const cols = session.cols || 120;
      const rows = session.rows || 30;
      sessions.delete(sessionKey);
      freshLaunchOnce.add(sessionKey);
      // Wipe the error message off the client terminal — otherwise it
      // stays visible on top of the fresh CLI's alt-screen for a beat.
      // \x1bc = full terminal reset (RIS), same as `tput reset`.
      for (const client of clients) {
        if (client.readyState === client.OPEN) {
          try {
            client.send(JSON.stringify({ type: "data", data: "\x1bc" }));
          } catch {}
        }
      }
      // Give the CLI a beat to fully release its lockfile before the
      // relaunch. 100ms is empirically enough for Claude Code.
      setTimeout(() => {
        // Pass the client's current geometry so the fresh PTY spawns
        // at the right size. Fixing it post-spawn via pty.resize()
        // works for Claude Code but leaves OpenCode's input box
        // mis-positioned until the next resize — its TUI reads the
        // initial size synchronously on startup and only redraws the
        // frame on SIGWINCH after that.
        let fresh;
        try {
          fresh = createSession(sessionKey, name, cwd, agent, {
            cols,
            rows,
          });
        } catch (err) {
          // e.g. host shell (bash) missing — tell the clients instead of
          // crashing the whole process from inside the timer callback.
          for (const client of clients) {
            if (client.readyState === client.OPEN) {
              try {
                client.send(
                  JSON.stringify({
                    type: "error",
                    message: `${err.message}（自动重连失败）`,
                  })
                );
              } catch {}
            }
          }
          return;
        }
        // Move the still-open clients over so they get output from the
        // new PTY. `createSession` already replaced the sessions map
        // entry for this key, so we just need to attach them.
        for (const client of clients) {
          if (client.readyState === client.OPEN) fresh.clients.add(client);
        }
      }, 100);
      return;
    }
    const tail = `\r\n[shell exited: ${exitCode}]\r\n`;
    appendBuffer(session, tail);
    for (const client of session.clients) {
      if (client.readyState === client.OPEN)
        client.send(JSON.stringify({ type: "exit", code: exitCode }));
    }
    sessions.delete(sessionKey);
  });

  return session;
}

// Pipeline work is sent to the project's persistent AI Agent PTY. Keep the
// prompt body and Enter in separate writes: TUI input widgets otherwise treat
// the whole chunk as a paste and do not submit it.
export async function dispatchPipelinePrompt(projectName, prompt, agent = "claude") {
  const cwd = deps.projectPath(projectName);
  if (!fs.existsSync(cwd)) {
    throw Object.assign(new Error("project not found"), { status: 404 });
  }
  await deps.ensureSkillLinked(cwd);

  const sessionKey = `${projectName}::${agent}`;
  const agentCfg = AGENTS[agent] || {};
  let session = sessions.get(sessionKey);
  // Session still in the map but the underlying PTY exited / is resetting (process killed,
  // rebuild in progress): treat the Agent as disconnected; delete and rebuild so the prompt always lands in a live session.
  if (session && (session.exited || session.resetPending)) {
    sessions.delete(sessionKey);
    session = null;
  }
  if (!session) {
    session = createSession(sessionKey, projectName, cwd, agent);
  }

  // Ensure the Agent is ready (TUI painted) before dispatch — also for sessions
  // just pulled up by a WebSocket client or rebuilt after a disconnect; writing
  // a prompt into the uninitialized TUI would be swallowed. If the Agent exits
  // while waiting, rebuild and keep waiting instead of waiting out the timeout.
  if (agentCfg.waitReadyOnCreate && !session.ready) {
    const deadline = Date.now() + OPENCODE_READY_TIMEOUT_MS;
    while (!session.ready && Date.now() < deadline) {
      // Recreate if the session was replaced in the map, or if the process died
      // while we were waiting (PTY exited but the map entry is not cleaned up yet).
      if (sessions.get(sessionKey) !== session || session.exited) {
        sessions.delete(sessionKey);
        session = createSession(sessionKey, projectName, cwd, agent);
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const body = trimTrailingChars(
    lfToCr(stripPromptControlChars(String(prompt))),
    "\r"
  );
  if (!body) throw new Error("pipeline prompt is empty");
  
  // After a stage ends, some TUIs stay in a non-input sub-view (e.g. subagent):
  // send the preset key sequence to exit back to the main input box, clear the
  // old prompt, then write the new one (sequence/delays are per-agent via
  // prePromptKeys; only OpenCode needs it now). In OpenCode's normal view UP
  // recalls the last prompt and the cursor may sit at line start, so Ctrl+U
  // fails; use Ctrl+A (to start) + Ctrl+K (to end) to clear the whole line.
  for (const step of agentCfg.prePromptKeys || []) {
    try {
      session.pty.write(step.keys);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, step.delay || 100));
  }
  
  session.pty.write(body);
  const writeDelay = agentCfg.promptWriteDelayMs || 100;
  await new Promise((resolve) => setTimeout(resolve, writeDelay));
  session.pty.write("\r");
}

/**
 * Send an interrupt signal to the project's AI Agent session:
 *   - "pause": interrupt the Agent TUI (stop the current streaming response /
 *     tool call and leave a clean input) using the agent's configured pauseKeys
 *   - "stop":  send one ESC → wait → send "/clear" to clear the conversation
 *     context; silently succeeds if there is no active session.
 *
 * Key constraints:
 *   1. The key sequence is agent-specific (AGENTS[<id>].pauseKeys). Claude: ESC1
 *      exits a subagent view / dialog; ESC2+ESC3 are an intentional double-ESC that
 *      clears the input-box draft. ESC1 stays outside Claude's double-ESC rewind
 *      window (~1000ms) so it never pairs with ESC2, while ESC2+ESC3 stay inside it
 *      to register as one double-ESC (caveat: an empty input box opens rewind instead
 *      of clearing — accepted trade-off). OpenCode: ESC is session_interrupt; a burst
 *      of 2-3 ESCs (spaced 500ms) first exits a subagent sub-view, then stops the
 *      running session. Agents without a config default to one ESC.
 *   2. Any input after the ESC burst must wait 500ms+ so the TUI settles and the
 *      double-ESC window is avoided.
 *   3. "stop" sends "/clear" rather than a natural-language instruction to avoid
 *      triggering a new task. "/clear" is the Agent's slash command and only
 *      clears the conversation context, without firing a new LLM request.
 */
export async function signalAgent(projectName, kind, agent = "claude") {
  const sessionKey = `${projectName}::${agent}`;
  const session = sessions.get(sessionKey);
  if (!session || !session.pty) return { existed: false, kind };

  // The interrupt key sequence is agent-specific: Claude needs ESC1 (exit subagent)
  // + a tight ESC2/ESC3 double-ESC (clear input draft), spaced to stay out of its
  // rewind window; OpenCode binds ESC to session_interrupt, so a burst of 2-3 ESCs
  // (spaced 500ms) first exits a subagent sub-view then stops the running session.
  // Default: one ESC for agents without a config.
  const agentCfg = AGENTS[agent] || {};
  const pauseKeys = agentCfg.pauseKeys || [{ keys: "\x1b" }];
  try {
    for (const step of pauseKeys) {
      session.pty.write(step.keys);
      if (step.delay) {
        await new Promise((r) => setTimeout(r, step.delay));
      }
    }
  } catch {
    // Ignore: the interrupt signal is best-effort
  }
  return { existed: true, kind };
}

/**
 * Return how many milliseconds since the project's AI Agent PTY last
 * produced any output. Used by the pipeline manager to check whether
 * the Agent has settled before treating a stage's artifact as final.
 * Returns Infinity if there is no active session — a missing session
 * counts as "idle" (nothing is happening).
 */
export function getAgentIdleMs(projectName, agent = "claude") {
  const sessionKey = `${projectName}::${agent}`;
  const session = sessions.get(sessionKey);
  if (!session || !session.pty || !session.lastOutputMs) return Infinity;
  return Date.now() - session.lastOutputMs;
}

export function handleWsConnection(ws, req) {
  const url = new URL(req.url, "http://localhost");
  const projectName = url.searchParams.get("project") || "__default__";
  const agent = resolveAgent(url.searchParams.get("agent"));
  const sessionKey = `${projectName}::${agent}`;
  // Client may hint at its viewport size via ?cols=&rows= so the initial
  // PTY spawn matches the actual xterm dimensions. TUIs like OpenCode
  // lay out their input box on the very first paint and only do partial
  // repaints on later SIGWINCH — so starting at the default 120x30 and
  // resizing afterwards leaves the input box mis-positioned until the
  // next resize event. Reasonable bounds to guard against garbage input.
  const clampInt = (v, min, max, def) => {
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, n));
  };
  const hintCols = clampInt(url.searchParams.get("cols"), 20, 500, 120);
  const hintRows = clampInt(url.searchParams.get("rows"), 5, 200, 30);
  let cwd = deps.workspaceRoot;
  try {
    const p = deps.projectPath(projectName);
    if (fs.existsSync(p)) cwd = p;
  } catch {}

  let session = sessions.get(sessionKey);
  const isNew = !session;
  if (!session) {
    // createSession throws a clear message when the host shell is missing
    // (e.g. no bash on Windows); surface it to the client instead of
    // letting the uncaught error take down the whole desktop app.
    try {
      session = createSession(sessionKey, projectName, cwd, agent, {
        cols: hintCols,
        rows: hintRows,
      });
    } catch (err) {
      try {
        ws.send(
          JSON.stringify({ type: "error", message: err.message || String(err) })
        );
      } catch {}
      ws.close(1011, "session create failed");
      return;
    }
  }
  session.clients.add(ws);
  // A brand-new session means the agent start command was just spawned
  // (createSession above). Signal the frontend so it can disable the
  // pipeline control buttons for the duration of the launch. Reattaching
  // to an existing session (page refresh / switching to a running agent)
  // does NOT spawn a command, so no signal is sent here.
  if (isNew) {
    try {
      ws.send(JSON.stringify({ type: "starting" }));
    } catch {}
  }
  // A client came back within the idle window — cancel any pending reap.
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  // Replay strategy for an existing PTY:
  //
  //   - Alt-screen session (TUI: Claude Code / OpenCode / vim …):
  //     The byte buffer is a stream of frame diffs and can contain
  //     partial CSI escapes after ring-buffer truncation — replaying
  //     it alone often leaves stuck characters at the top-left (";2"
  //     and friends). But NOT replaying it at all leaves the terminal
  //     black until the CLI happens to emit its next frame, which can
  //     take a while for an idle TUI.
  //
  //     Compromise:
  //       1. Restore DEC private modes (alt-screen, mouse tracking,
  //          bracketed paste, cursor visibility). Without this the
  //          client would land on the normal screen with no mouse.
  //       2. Replay the byte buffer so something visible appears
  //          immediately — even if it's slightly garbled.
  //       3. Send Ctrl+L to the CLI so it renders a full fresh frame
  //          at the current terminal size. TUIs treat Ctrl+L as
  //          "redraw everything" and their clean frame overwrites any
  //          replay garbage that lingered near the top-left.
  //
  //   - Normal-screen session (bare bash / login shell):
  //     Replay the byte buffer as before — scrollback is meaningful
  //     here and the client would see an empty terminal otherwise.
  //
  // 1049 / 1047 = alt-screen; either means we're in a TUI.
  const inAltScreen =
    !isNew && (session.modes.has(1049) || session.modes.has(1047));
  const chunks = [];
  if (!isNew) {
    const prefix = buildModePrefix(session);
    if (prefix) chunks.push(prefix);
    if (session.buffer) {
      // If the buffer spans a size change (a previous SIGWINCH / user
      // drag or the OpenCode-nudge that happens on other agents in the
      // same tab) the pre-change bytes were laid out for a different
      // cols/rows and will render mis-aligned when we replay them at
      // the current terminal size. Snap the replay to the last full
      // repaint marker we can find (`ESC[2J` / `ESC[3J` — the same
      // "erase display" escape TUIs emit before a fresh frame). This
      // keeps replay geometrically consistent AND much shorter, so the
      // scrollback stays close to where the user left it.
      let replay = session.buffer;
      const RESET_RE = new RegExp(ESC + "\\[[23]J", "g");
      let match;
      let lastIdx = -1;
      while ((match = RESET_RE.exec(replay)) !== null) lastIdx = match.index;
      if (lastIdx > 0) replay = replay.slice(lastIdx);
      chunks.push(replay);
    }
  }
  if (chunks.length) {
    ws.send(JSON.stringify({ type: "data", data: chunks.join("") }));
  }
  // Tell the client whether the current session needs a size-nudge
  // relayout kick after reattach. Only OpenCode reliably needs it —
  // its DECSTBM'd input box goes black otherwise. Claude Code repaints
  // its entire conversation buffer on every SIGWINCH, so nudging it
  // duplicates all messages in the scrollback and yanks the scrollbar
  // to the top. Qwen Code is excluded too: it is never resized (see the
  // resize handler) because its full-screen repaint drops the rendered
  // conversation, so no nudge must reach it either. Plain shells (no
  // alt-screen) also don't benefit from a nudge. So we gate on
  // agent === "opencode" and only when it's still in alt-screen mode.
  if (!isNew) {
    const needsNudge = agent === "opencode" && inAltScreen;
    try {
      ws.send(
        JSON.stringify({ type: "attach-hint", nudgeResize: needsNudge })
      );
    } catch {}
  }
  // NOTE: we intentionally do NOT poke the PTY size here to force a
  // TUI relayout. Every server-side variant (Ctrl+L, same-size resize,
  // shrink-and-restore with various delays) either left OpenCode's
  // input box blacked out (because DECSTBM'd scroll regions ignore
  // Ctrl+L) or half-painted the screen (because OpenCode picked up
  // the intermediate size and did a full relayout there, then only
  // did an incremental at the final size, leaving old cells around).
  //
  // The client-side WebShell drives a *real* size-change nudge in
  // ws.onopen after replay — that mirrors the "drag the side resizer"
  // action that empirically works, and stays out of the server's way.

  // Control keys that would either quit AI Agent or drop the user back to
  // the host shell where they could run arbitrary commands. We strip them
  // from every input frame. Two consecutive Ctrl+C is AI Agent's own
  // "quit" shortcut, so filtering Ctrl+C also prevents that path.
  //   0x03 = Ctrl+C (SIGINT)
  //   0x04 = Ctrl+D (EOF — makes REPLs exit)
  //   0x1a = Ctrl+Z (SIGTSTP — suspends the foreground process)
  //   0x1c = Ctrl+\  (SIGQUIT)
  const BLOCKED_CONTROL = new Set(["\x03", "\x04", "\x1a", "\x1c"]);
  function sanitizeInput(str) {
    let out = "";
    let blocked = false;
    for (const ch of String(str)) {
      if (BLOCKED_CONTROL.has(ch)) {
        blocked = true;
        continue;
      }
      out += ch;
    }
    return { out, blocked };
  }
  function notifyBlocked() {
    // Silently drop blocked control keys. Writing a textual notice into
    // the terminal here would land on the TUI's alt-screen and corrupt
    // its layout (leftover banner + shifted lines on subsequent input).
    // We instead surface the block via a structured message the frontend
    // can render as a toast if it wants.
    if (ws.readyState === ws.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "blocked" }));
      } catch {}
    }
  }

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "input") {
      let input = String(msg.data);
      // Qwen Code's Ctrl+L (redraw) repaint loses already-rendered conversation content, so block forwarding it.
      if (agent === "qwen") input = input.replace(/\f/g, "");
      const { out, blocked } = sanitizeInput(input);
      if (blocked) notifyBlocked();
      if (out.length) {
        session.pty.write(out);
      }
    } else if (msg.type === "resize") {
      const cols = Number(msg.cols) || 80;
      const rows = Number(msg.rows) || 24;
      session.cols = cols;
      session.rows = rows;
      // Qwen Code's full-screen repaint on resize is unreliable and loses already-rendered
      // conversation content (only the welcome screen remains after refresh/zoom). To keep the
      // session, qwen never forwards resize to the PTY, preserving its startup size; content is only replayed from the buffer.
      if (agent !== "qwen") {
        try {
          session.pty.resize(cols, rows);
        } catch {}
      }
    } else if (msg.type === "command") {
      // Injecting a prompt into TUIs like AI Agent has two subtle traps:
      //   1. Enter is CR (\r), not LF. `\n` alone would only insert a newline
      //      inside the multiline input box.
      //   2. Writing the text + \r in a single chunk is often treated by
      //      terminal input readers as a "paste" (bracketed-paste mode), so
      //      the trailing \r counts as part of the pasted content instead of
      //      a submit key. We must write the body first, wait a beat, then
      //      write the CR separately so the app sees a real "Enter" event.
      // Also sanitize any embedded control keys just in case.
      const { out } = sanitizeInput(lfToCr(String(msg.data)));
      const body = trimTrailingChars(out, "\r");
      if (body.length) {
        session.pty.write(body);
      }
      // 60ms is enough for Ink / prompt_toolkit / readline to finish
      // consuming the pasted body before the standalone Enter arrives.
      setTimeout(() => {
        try {
          session.pty.write("\r");
        } catch {}
      }, 60);
    } else if (msg.type === "reset") {
      // Explicit user request: kill the current PTY and mark this
      // sessionKey so the very next attach launches the CLI without a
      // resume flag. That's all we need — no on-disk state to scrub,
      // because "should we resume" is now an in-memory decision.
      freshLaunchOnce.add(sessionKey);
      session.buffer = "";
      session.modes = new Set();
      // Silence data broadcasting to other clients during teardown so
      // they don't see the CLI's exit banner.
      session.resetPending = true;
      session.resetWs = ws;
      // Delay reset-ack until pty.onExit actually fires — this ensures
      // the previous CLI (e.g. Claude Code) has fully released its
      // session lock before we spawn the replacement. Without this,
      // the FIRST reset after a fresh server start reliably produces a
      // black screen because the new CLI races the old one on its
      // sqlite lock; the SECOND reset then works because by that time
      // the old process has finished dying.
      session.resetTimer = setTimeout(() => {
        // Safety net: if onExit never fires (very unlikely), fall back
        // to acking anyway so the UI doesn't get stuck.
        if (!session.resetPending) return;
        session.resetPending = false;
        const rws = session.resetWs;
        session.resetWs = null;
        session.resetTimer = null;
        sessions.delete(sessionKey);
        if (rws && rws.readyState === rws.OPEN) {
          try {
            rws.send(JSON.stringify({ type: "reset-ack" }));
          } catch {}
        }
      }, 3000);
      try {
        session.pty.kill();
      } catch {}
    }
  });

  ws.on("close", () => {
    session.clients.delete(ws);
    // Keep the PTY alive so page-refresh / tab-switch resumes the same
    // AI Agent conversation. But if nobody reconnects within
    // IDLE_REAP_MS, reap the PTY to release memory and stop the model
    // process. The next attach will start a fresh PTY and use the CLI's
    // own `-c` to resume context.
    if (session.clients.size === 0) {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      const reap = async () => {
        session.idleTimer = null;
        if (session.clients.size > 0) return; // someone reconnected
        // Don't reap a session while the pipeline is actively driving it —
        // otherwise a long stage whose terminal nobody is watching gets
        // killed mid-work. Reschedule and check again later.
        try {
          const busy = await deps.isProjectBusy(session.projectName);
          if (busy) {
            session.idleTimer = setTimeout(reap, IDLE_REAP_MS);
            return;
          }
        } catch {}
        try {
          session.pty.kill();
        } catch {}
        // Only remove the map entry if it still points at this session — a
        // replacement (reconnect / pipeline dispatch) may own the key now and
        // must not be deleted by a stale reap.
        if (sessions.get(sessionKey) === session) {
          sessions.delete(sessionKey);
          console.log(`[mimic-refactorer] delete idle agent session: ${sessionKey}`);
        }
      };
      session.idleTimer = setTimeout(reap, IDLE_REAP_MS);
    }
  });
}
