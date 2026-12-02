import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import WebShell from "./WebShell.jsx";
import ImportPanel from "./ImportPanel.jsx";
import PipelineWorkbench from "./PipelineWorkbench.jsx";
import SourceBrowser from "./SourceBrowser.jsx";
import { marked } from "marked";
import hljs from "highlight.js/lib/core";
import yaml from "highlight.js/lib/languages/yaml";
import bash from "highlight.js/lib/languages/bash";
import markdown from "highlight.js/lib/languages/markdown";
import json from "highlight.js/lib/languages/json";
import javascript from "highlight.js/lib/languages/javascript";
import { api } from "./api";
import { authFetch } from "./auth.js";
import { getPipelineType } from "./pipelineRegistry";
import { useI18n } from "./i18n";

// Skill instructions (SKILL.md) often contain YAML / Bash / Markdown code blocks,
// so preview them with highlight.js — register common languages only, rest use highlightAuto.
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("json", json);
hljs.registerLanguage("javascript", javascript);

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Skill-edit dialog "instructions" preview: override the code renderer to highlight code blocks with hljs.
marked.use({
  renderer: {
    code({ text, lang }) {
      let html;
      try {
        html = lang
          ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
          : hljs.highlightAuto(text).value;
      } catch {
        html = escapeHtml(text);
      }
      const langClass = lang ? ` class="language-${lang}"` : "";
      return `<pre class="hljs"><code${langClass}>${html}</code></pre>`;
    },
  },
});

// Resolve the actually applied theme from the saved theme value. Supports "auto" following the system.
function resolveAppliedTheme(saved) {
  if (saved === "auto") {
    if (typeof window !== "undefined" && window.matchMedia) {
      return window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
    }
    return "dark";
  }
  return saved || "dark";
}

// Compare whether two /api/agents responses match (only the fields the frontend uses).
// refreshAgents keeps the agents reference when content is unchanged, so the visibleAgents
// reference stays stable → no WebShell WS reconnect → running pipelines aren't auto-paused.
// When only agent-irrelevant settings (model/key) change, /api/agents is unchanged, so no side effects.
function sameAgentList(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return (
      !!x && !!y &&
      x.id === y.id &&
      x.enabled === y.enabled &&
      x.available === y.available
    );
  });
}

// ---- Persisted app state ----
// Global UI state lives in a single localStorage key `app` (theme, selected
// project, active tab, default agent, sidebar width, source tree width),
// stored as a JSON blob.
// Per-project overrides (the agent a project is bound to) live in that
// project's `pipeline_<project>` blob, which PipelineWorkbench manages for the
// pipeline type/stages using the same merge semantics.
const APP_STATE_KEY = "app";

function readAppState() {
  try {
    const raw = localStorage.getItem(APP_STATE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeAppState(update) {
  try {
    const next =
      typeof update === "function"
        ? update(readAppState())
        : { ...readAppState(), ...(update || {}) };
    localStorage.setItem(APP_STATE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

// Read a project's `pipeline_<project>` blob. The agent the project is bound
// to lives here; type/stages are stored in the same blob by the workbench.
function readPipelineProject(project) {
  try {
    if (!project) return {};
    const raw = localStorage.getItem(`pipeline_${project}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePipelineProject(project, update) {
  try {
    if (!project) return;
    const key = `pipeline_${project}`;
    const next =
      typeof update === "function"
        ? update(readPipelineProject(project))
        : { ...readPipelineProject(project), ...(update || {}) };
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

// One-time migration: fold the legacy `srf.*` keys into the `app` JSON, and the
// legacy `srf.projectAgents` { project: agentId } map into each project's
// `pipeline_<project>` blob. Idempotent — after the first run the legacy keys
// are gone, so subsequent loads short-circuit.
(function migratePersistedState() {
  try {
    const legacyKeys = [
      "srf.theme",
      "srf.selected",
      "srf.tab",
      "srf.agent",
      "srf.sideWidth",
    ];
    if (localStorage.getItem(APP_STATE_KEY) === null) {
      const legacy = {};
      legacyKeys.forEach((k) => {
        const v = localStorage.getItem(k);
        if (v !== null) legacy[k.slice(4)] = v;
      });
      // Fold the intermediate `app_state` blob in case a previous build wrote it.
      const prevRaw = localStorage.getItem("app_state");
      if (prevRaw !== null) {
        try {
          Object.assign(legacy, JSON.parse(prevRaw) || {});
        } catch {}
      }
      localStorage.setItem(APP_STATE_KEY, JSON.stringify(legacy));
    }
    // Remove the legacy keys in case a partial migration left them behind.
    legacyKeys.forEach((k) => localStorage.removeItem(k));
    localStorage.removeItem("app_state");
    // Per-project agent bindings move from the map key to pipeline_<project>.
    const agentsRaw = localStorage.getItem("srf.projectAgents");
    if (agentsRaw !== null) {
      try {
        const map = JSON.parse(agentsRaw) || {};
        Object.entries(map).forEach(([project, agentId]) => {
          if (project && agentId)
            writePipelineProject(project, (s) => {
              s.agent = agentId;
              return s;
            });
        });
      } catch {}
      localStorage.removeItem("srf.projectAgents");
    }
    // The source tree width used to live in its own key; fold it into `app` if
    // the blob does not carry one yet, then drop the standalone key.
    const treeWidthRaw = localStorage.getItem("srcTreeWidth");
    if (treeWidthRaw !== null) {
      writeAppState((s) => {
        if (s.srcTreeWidth != null) return s;
        const w = Number(treeWidthRaw);
        return { ...s, srcTreeWidth: Number.isFinite(w) ? w : 320 };
      });
      localStorage.removeItem("srcTreeWidth");
    }
    // The per-tab shell toggle key was renamed from `shell` to `sideShow`;
    // fold any old value under the new name and drop the old key.
    writeAppState((s) => {
      if (s.shell == null) return s;
      const { shell, ...rest } = s;
      return { ...rest, sideShow: s.sideShow ?? shell };
    });
  } catch {
    // ignore storage errors
  }
})();

// Theme init — runs synchronously at module load, ahead of any component's useEffect.
// This way WebShell reads restored CSS variables when first creating xterm, instead of
// the default dark palette; avoids a brief black flash in light mode.
(function initTheme() {
  try {
    const saved = readAppState().theme || "auto";
    document.documentElement.setAttribute("data-theme", resolveAppliedTheme(saved));
  } catch {}
})();

export default function App() {
  const { t } = useI18n();
  const [projects, setProjects] = useState([]);
  const [selected, setSelected] = useState(() => readAppState().selected || "");
  const [tab, setTab] = useState(() => {
    // Restore to the last tab after F5. Legacy workbench / review / report
    // values are mapped onto the new pipeline workbench.
    const state = readAppState();
    const saved = state.tab;
    const selectedName = state.selected || "";
    const normalized = ["workbench", "review", "report"].includes(saved)
      ? "pipeline"
      : saved;
    if (
      normalized &&
      ["projects", "pipeline", "source"].includes(normalized)
    ) {
      if (normalized === "projects" || selectedName) return normalized;
    }
    return "projects";
  }); // projects | pipeline | source
  const [toastMsg, setToastMsg] = useState(null);
  const [downloading, setDownloading] = useState(null); // project name | null
  const [importOpen, setImportOpen] = useState(false);
  // Incremented when the "refresh projects" button is clicked, to replay the fade-in on the project list.
  const [listPulse, setListPulse] = useState(0);
  // Confirm dialog for removing a project from the workspace.
  const [removeTarget, setRemoveTarget] = useState(null); // string | null
  // For the destructive path (git/zip copies), require the user to
  // type the project name — GitLab-style — before the button unlocks.
  const [removeConfirmText, setRemoveConfirmText] = useState("");
  useEffect(() => {
    // Reset the typed confirmation every time the dialog reopens.
    setRemoveConfirmText("");
  }, [removeTarget]);
  // Global settings modal (currently just Anthropic API key).
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Theme setting, shared with the settings modal. The module-level initTheme
  // already set data-theme before first paint; this state keeps it in sync
  // afterwards and persists to the `app` JSON. "auto" follows the OS scheme live.
  const [theme, setTheme] = useState(() => readAppState().theme || "auto");
  const appliedTheme = resolveAppliedTheme(theme);
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", appliedTheme);
  }, [appliedTheme]);
  useEffect(() => {
    if (theme !== "auto") return;
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const handler = () => {
      document.documentElement.setAttribute(
        "data-theme",
        mq.matches ? "light" : "dark"
      );
    };
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [theme]);
  const changeTheme = useCallback((next) => {
    setTheme(next);
    writeAppState((s) => ({ ...s, theme: next }));
  }, []);
  // Available AI Agent CLI backends (fetched from server) and the one currently
  // selected. Agent selection is bound to the project: different projects can
  // stay on different Agents — switching Agent in the dropdown only affects the
  // current project. Each project's binding is stored in its
  // `pipeline_<project>` blob (the same key PipelineWorkbench uses for the
  // pipeline type/stages); app.agent stays the fallback default.
  const [agents, setAgents] = useState([]);
  const [agent, setAgentRaw] = useState(() => readAppState().agent || "");
  // WebShell connection status for the currently selected (project, agent); used to
  // disable control buttons while the agent starts/reconnects/resets and re-sync state after.
  const [activeAgentStatus, setActiveAgentStatus] = useState("connected");
  // Incremented on each real agent start command (server creates a new session), so
  // pipeline buttons disable only while the start command runs, not on state edges.
  const [startingNonce, setStartingNonce] = useState(0);
  // Wraps setAgent: any UI-triggered switch also writes the current project's
  // binding into its pipeline_<project> blob. When no project is selected (e.g.
  // startup init) it only updates global state as the next default.
  const setAgent = useCallback(
    (updater) => {
      setAgentRaw((cur) => {
        const next = typeof updater === "function" ? updater(cur) : updater;
        if (next && selected) {
          writePipelineProject(selected, (s) => {
            s.agent = next;
            return s;
          });
        }
        return next;
      });
    },
    [selected]
  );
  // When switching projects, if the new project has a bound Agent, switch back to it automatically.
  useEffect(() => {
    if (!selected) return;
    const bound = readPipelineProject(selected).agent;
    if (bound && bound !== agent) {
      setAgentRaw(bound);
    }
    // Only selected matters in deps; a pipeline_<project>.agent write itself must
    // not trigger a switch (otherwise the user's choice gets written back then
    // re-read → loop).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);
  // Each (project, agent) pair keeps its own WebShell instance; switching project or
  // agent only toggles visibility, never reconnects. shellRefs indexes command handles
  // by "project::agent". The WS of a project you switch away from stays alive, so the
  // server won't reap the PTY session after IDLE_REAP_MS because clients hit zero.
  const shellKey = (proj, ag) => `${proj}::${ag}`;
  const shellRefs = useRef({});
  const activeShell = () =>
    selected && agent ? shellRefs.current[shellKey(selected, agent)] || null : null;
  // Ensure a live Agent WS before a pipeline start dispatches its prompt (see
  // WebShell.ensureConnected). Returns true when the connection is (or just
  // became) usable; false when it could not be established so the caller aborts
  // loudly instead of sending the prompt into an unwatched session.
  const ensureAgentConnected = useCallback(async () => {
    const shell =
      selected && agent ? shellRefs.current[shellKey(selected, agent)] : null;
    return shell && typeof shell.ensureConnected === "function"
      ? await shell.ensureConnected()
      : true;
  }, [selected, agent]);
  const blockedThrottleRef = useRef(false);
  const disconnectThrottleRef = useRef(false);
  // Set of (project, agent) pairs that have been mounted. A WebShell is created only
  // the first time a pair is entered, then kept; switching back reuses the existing WS, no -c restart.
  const [mountedShells, setMountedShells] = useState(() => {
    const savedSelected = readAppState().selected;
    return agent && savedSelected
      ? new Set([shellKey(savedSelected, agent)])
      : new Set();
  });
  useEffect(() => {
    if (!agent || !selected) return;
    const key = shellKey(selected, agent);
    setMountedShells((s) => {
      if (s.has(key)) return s;
      const next = new Set(s);
      next.add(key);
      return next;
    });
  }, [agent, selected]);

  // The sidebar Agent dropdown only shows "enabled" agents. entries with enabled === false
  // are explicitly disabled by the user in settings — different from available === false
  // (missing API key), which still shows the entry, just with an "(not configured)" hint.
  // useMemo keeps the reference stable: WebShell's WS effect lists agents in deps, and
  // a fresh array each render would make the WS reconnect repeatedly and flash a "connection error".
  const visibleAgents = useMemo(
    () => agents.filter((a) => a.enabled !== false),
    [agents]
  );

  // Load the list of available agents once. If the persisted choice is no
  // longer offered by the server, fall back to the server default.
  const refreshAgents = useCallback(async () => {
    try {
      const { agents: list, default: def } = await api.listAgents();
      const normalized = list || [];
      // Keep the old reference when content is unchanged (functional setState returning the
      // same prev → React skips re-render), avoiding a WebShell reconnect from a visibleAgents
      // reference change, which would auto-pause the pipeline. See the sameAgentList comment.
      setAgents((prev) => (sameAgentList(prev, normalized) ? prev : normalized));
      setAgent((cur) => {
        // Only pick among enabled (enabled !== false) agents, so the sidebar doesn't stay
        // locked on a disabled agent after the user unchecks it in settings.
        const visible = normalized.filter((a) => a.enabled !== false);
        if (cur && visible.some((a) => a.id === cur)) return cur;
        return def && visible.some((a) => a.id === def) ? def : visible[0]?.id || "";
      });
    } catch {
      // Fallback so the UI still functions if /api/agents is unavailable
      setAgents([{ id: "claude" }]);
      setAgent((cur) => cur || "claude");
    }
  }, []);
  useEffect(() => {
    refreshAgents();
  }, [refreshAgents]);

  useEffect(() => {
    if (agent) writeAppState((s) => ({ ...s, agent }));
  }, [agent]);

  // Close the import modal on ESC. Only bound while the modal is open so we
  // don't interfere with terminal keybindings otherwise.
  useEffect(() => {
    if (!importOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape") setImportOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [importOpen]);

  // Same ESC-to-close for the remove-project confirm modal.
  useEffect(() => {
    if (!removeTarget) return;
    const onKey = (e) => {
      if (e.key === "Escape") setRemoveTarget(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [removeTarget]);

  // Same ESC-to-close for the settings modal.
  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

  // Whether the right-side webshell is collapsed. Default depends on tab:
  //   - "projects" / "source" are read-mostly, so shell is collapsed.
  //   - "pipeline" drives AI Agent, so shell is ALWAYS open — collapsing it
  //     only lasts for the current visit; switching back re-opens the panel.
  // For the other tabs a manual expand/collapse is remembered per tab in
  // `app.sideShow[tab]` so switching tabs (or reloading) doesn't reset it.
  const shellDefaultForTab = (t) => t === "pipeline";
  const [shellOpen, setShellOpen] = useState(() => {
    if (tab === "pipeline") return true;
    const persisted = readAppState().sideShow;
    return persisted && typeof persisted[tab] === "boolean"
      ? persisted[tab]
      : shellDefaultForTab(tab);
  });
  // Track which tab we were on last, so we only auto-toggle on tab CHANGE
  // (not on every render). The user can still manually collapse/expand on
  // the current tab; pipeline always re-opens when we switch back to it
  // (intentionally not persisted for pipeline).
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (prevTabRef.current !== tab) {
      prevTabRef.current = tab;
      if (tab === "pipeline") {
        setShellOpen(true);
        return;
      }
      const persisted = readAppState().sideShow;
      setShellOpen(
        persisted && typeof persisted[tab] === "boolean"
          ? persisted[tab]
          : shellDefaultForTab(tab)
      );
    }
  }, [tab]);
  // Remember each tab's shell state in the `app` blob. Pipeline is excluded:
  // it is always open, so persisting (or restoring) its state is pointless.
  useEffect(() => {
    if (tab === "pipeline") return;
    writeAppState((s) => ({
      ...s,
      sideShow: { ...(s.sideShow || {}), [tab]: Boolean(shellOpen) },
    }));
  }, [tab, shellOpen]);
  // After the shell toggles, tell xterm to recompute cols/rows once.
  useEffect(() => {
    const t = setTimeout(() => activeShell()?.fit?.(), 200);
    return () => clearTimeout(t);
  }, [shellOpen, agent]);

  // Side panel width, persisted so users don't have to redo it every time.
  const [sideWidth, setSideWidth] = useState(() => {
    const v = Number(readAppState().sideWidth);
    return Number.isFinite(v) && v >= 280 && v <= 1200 ? v : 480;
  });
  const [resizing, setResizing] = useState(false);
  // Only persist the width; do NOT call fit() here or AI Agent will be
  // resized every frame while dragging and its TUI will look garbled.
  useEffect(() => {
    writeAppState((s) => ({ ...s, sideWidth }));
  }, [sideWidth]);

  const onResizerMouseDown = (e) => {
    e.preventDefault();
    setResizing(true);
    const startX = e.clientX;
    const startW = sideWidth;
    const onMove = (ev) => {
      // resizer sits to the LEFT of the side panel, so dragging left grows side
      const dx = startX - ev.clientX;
      const next = Math.min(1200, Math.max(280, startW + dx));
      setSideWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      // Fit once, after the user releases the mouse. This sends a single
      // resize event to the PTY instead of one per animation frame.
      activeShell()?.fit?.();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  const toast = useCallback((msg, kind = "ok") => {
    setToastMsg({ msg, kind });
    setTimeout(() => setToastMsg(null), 2500);
  }, []);

  // WebView2 has no download dialog (it silently saves to the system Downloads
  // folder), so fetch the zip ourselves: the user gets progress, an explicit
  // success/failure toast, and the saved file name&size in the message.
  async function downloadProject(p) {
    if (downloading) return;
    setDownloading(p.name);
    try {
      const resp = await authFetch(api.downloadUrl(p.name));
      if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try {
          const j = await resp.json();
          if (j.error) detail = j.error;
        } catch {}
        throw new Error(detail);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${p.name}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      const size =
        blob.size >= 1048576
          ? `${(blob.size / 1048576).toFixed(1)}MB`
          : `${Math.max(1, Math.round(blob.size / 1024))}KB`;
      // WebView2 (desktop window) has no download UI, so we state where the
      // file went. In a regular browser the browser's own download manager
      // already handles feedback and the save location may differ, so we stay
      // silent (only errors are always surfaced, in the catch below).
      const isWebView2 =
        typeof window !== "undefined" &&
        !!window.chrome &&
        !!window.chrome.webview;
      if (isWebView2) {
        toast(
          t("project.downloadOk", { name: `${p.name}.zip（${size}）` }),
          "ok"
        );
      }
    } catch (e) {
      toast(t("common.downloadFailed", { msg: e.message }), "err");
    } finally {
      setDownloading(null);
    }
  }

  useEffect(() => {
    writeAppState((s) => ({ ...s, selected }));
  }, [selected]);

  useEffect(() => {
    writeAppState((s) => ({ ...s, tab }));
  }, [tab]);

  // Collect the pipeline type selected for each project on the workbench,
  // so the project list status pill matches the workbench state. The
  // workbench stores one JSON blob per project under `pipeline_<project>`.
  function collectSelectedPipelineTypes() {
    const map = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith("pipeline_")) {
          const project = key.slice("pipeline_".length);
          try {
            const value = JSON.parse(localStorage.getItem(key) || "{}");
            if (project && value && typeof value.type === "string")
              map[project] = value.type;
          } catch {
            // skip unparseable entries
          }
        }
      }
    } catch {}
    return map;
  }

  const refreshProjects = useCallback(async () => {
    try {
      const typeMap = collectSelectedPipelineTypes();
      const { projects } = await api.listProjects(typeMap);
      setProjects(projects);
      // Preserve the current selection if it still exists; otherwise clear it.
      // We intentionally do NOT auto-select the first project — an accidental
      // default selection can bootstrap an AI Agent PTY for a project the user
      // never intended to open.
      setSelected((cur) => {
        if (cur && projects.some((p) => p.name === cur)) return cur;
        return "";
      });
      return projects;
    } catch (e) {
      toast(t("project.listLoadFailed", { msg: e.message }), "err");
    }
  }, [toast]);

  useEffect(() => {
    refreshProjects();
  }, []);

  // Poll the projects list every 30s so session-state pills stay accurate
  // without the user having to click the refresh icon. Only poll while the user is on
  // the "projects" tab: the other tabs (pipeline / source) don't need the real-time
  // list state, so stop when leaving; fetch once immediately on return, then resume the timer.
  // Polling also pauses while the tab is hidden (document.hidden).
  const refreshRef = useRef(refreshProjects);
  useEffect(() => {
    refreshRef.current = refreshProjects;
  }, [refreshProjects]);
  useEffect(() => {
    if (tab !== "projects") return;
    // Refresh once right after switching to the projects tab so state calibrates immediately, no 5s wait.
    refreshRef.current?.();
    let timer = null;
    const tick = () => {
      if (!document.hidden) refreshRef.current?.();
    };
    const start = () => {
      stop();
      timer = setInterval(tick, 5000);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        // Refresh once immediately when the tab becomes visible again, then
        // resume the periodic poll.
        refreshRef.current?.();
        start();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [tab]);

  // Earlier this used setTimeout(500) + setTimeout(2000) to call refreshProjects twice,
  // so the project list's "connection state" pill would jump from idle to connected ASAP.
  // Now WebShell's onStatus callback already corrects sessionState back to the UI at the
  // moment the WS state changes (see the <WebShell onStatus={...} /> below),
  // so an extra server fetch is redundant and slow — the timed refresh was removed.

  function sendCommand(cmd) {
    const sh = activeShell();
    if (!sh) return;
    sh.sendCommand(cmd);
    sh.focus();
    toast(t("agent.sentToSession"));
  }

  // "添加到Agent对话": type the given text into the active agent session as
  // raw input (no trailing Enter, so the user can review/extend it before
  // submitting). The shell stays mounted even when the sidebar is collapsed,
  // so the panel is surfaced so the injected text is visible.
  async function sendToAgent(text) {
    const sh = activeShell();
    if (!sh) return;
    await ensureAgentConnected();
    sh.sendInput(text);
    setShellOpen(true);
    sh.focus();
    toast(t("agent.sentToSession"));
  }

  async function removeProject(name) {
    try {
      await api.removeProject(name);
      toast(t("project.removed", { name }));
      if (selected === name) setSelected("");
      refreshProjects();
    } catch (e) {
      toast(t("project.removeFailed", { msg: e.message }), "err");
    }
  }

  const current = projects.find((p) => p.name === selected);

  return (
    <div
      className={`app${resizing ? " resizing" : ""}${shellOpen ? "" : " shell-collapsed"}`}
      style={{ "--side-width": `${sideWidth}px` }}
    >
      <div className="header">
        <div className="title">
          <svg
            className="title-icon"
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 303 303"
            preserveAspectRatio="xMidYMid meet"
            aria-hidden="true"
          >
            <g
              transform="translate(0,303) scale(0.1,-0.1)"
              fill="currentColor"
              stroke="none"
            >
              <path d="M1460 2613 c-8 -3 -44 -23 -80 -44 -152 -90 -369 -132 -475 -93 -22 8 -66 17 -97 20 -55 7 -58 6 -90 -27 -32 -33 -53 -65 -92 -138 -29 -56 -19 -130 30 -216 53 -91 69 -151 67 -255 -1 -88 -2 -96 -21 -143 -7 -16 -12 -30 -12 -32 0 -2 -30 -71 -66 -152 -114 -256 -138 -412 -94 -622 42 -203 138 -325 320 -407 41 -19 83 -39 92 -44 10 -6 30 -10 45 -10 38 0 209 -44 258 -67 51 -23 123 -73 155 -108 31 -34 91 -65 125 -65 37 0 62 15 126 75 76 73 155 109 321 150 270 66 397 146 477 300 90 173 107 447 40 630 -15 40 -29 73 -79 180 -121 261 -128 370 -35 563 72 150 62 216 -50 340 -47 53 -76 58 -174 33 -94 -25 -151 -26 -244 -6 -81 17 -162 49 -270 104 -76 40 -132 50 -177 34z m244 -342 c284 -99 389 -422 242 -744 -37 -81 -71 -183 -80 -239 -18 -102 74 -286 159 -318 41 -16 114 -12 132 6 14 13 15 24 5 75 -13 70 -8 87 23 95 51 13 93 -44 101 -139 7 -65 -17 -112 -72 -145 -34 -20 -49 -23 -119 -19 -98 6 -164 33 -222 90 -24 22 -43 45 -43 50 0 5 -8 21 -19 35 -10 15 -24 45 -31 67 -7 22 -16 45 -20 50 -4 6 -12 37 -19 70 -16 71 -27 95 -45 95 -22 0 -26 -24 -26 -148 0 -150 16 -185 100 -217 60 -23 75 -49 45 -79 -19 -19 -89 -22 -132 -5 -35 13 -77 53 -106 99 -20 31 -23 53 -27 195 -5 146 -7 160 -24 163 -30 6 -36 -16 -36 -129 0 -185 -29 -274 -103 -319 -59 -37 -127 -19 -127 33 0 28 8 39 44 57 40 21 57 73 63 201 6 119 1 154 -24 163 -28 11 -43 -21 -43 -90 0 -223 -112 -379 -271 -378 -97 1 -189 64 -189 129 0 76 61 163 129 184 46 13 87 6 96 -16 6 -18 -27 -58 -66 -79 -37 -18 -46 -61 -20 -87 26 -26 71 -26 109 1 99 71 98 256 -3 449 -80 155 -100 225 -100 363 0 103 3 122 27 178 66 154 219 276 398 317 85 19 216 13 294 -14z" />
              <path d="M1478 2054 c-7 -14 -29 -30 -55 -40 -43 -17 -46 -17 -89 4 l-44 22 0 -116 0 -116 36 -53 c60 -91 128 -138 141 -98 3 7 -11 27 -30 45 -77 75 -99 114 -105 189 l-5 70 41 -7 c33 -5 51 -1 91 20 43 22 52 24 64 12 26 -26 94 -40 134 -28 l36 11 -6 -62 c-8 -85 -28 -119 -119 -209 -43 -43 -78 -80 -78 -83 0 -3 12 -5 28 -5 21 0 45 18 101 73 97 94 111 125 111 250 0 108 -5 114 -66 82 -16 -8 -37 -15 -47 -15 -28 0 -75 28 -82 49 -9 30 -44 34 -57 5z" />
              <path d="M1491 1937 c-6 -6 -11 -23 -11 -38 0 -24 -5 -28 -32 -31 -25 -2 -33 -8 -33 -23 0 -15 8 -21 33 -23 29 -3 32 -6 32 -37 0 -18 6 -35 13 -38 24 -8 37 6 37 39 0 30 3 34 28 34 15 0 33 4 41 9 22 14 -5 41 -40 41 -26 0 -29 3 -29 34 0 36 -19 53 -39 33z" />
              <path d="M1288 1588 c-22 -7 -28 -16 -28 -39 0 -45 42 -79 96 -79 60 0 74 8 74 40 0 29 -48 80 -75 80 -7 0 -19 2 -27 4 -7 3 -25 0 -40 -6z" />
              <path d="M1601 1564 c-21 -17 -31 -35 -31 -54 0 -32 14 -40 72 -40 57 0 98 31 98 75 0 37 -12 45 -70 45 -27 0 -48 -8 -69 -26z" />
            </g>
          </svg>
          Mimic Refactorer<small>{t("app.title")}</small>
        </div>
        <div className="project-picker">
          <label style={{ color: "var(--text-muted)" }}>{t("nav.currentProject")}</label>
          <select
            value={selected}
            onChange={(e) => {
              const nextProject = e.target.value;
              const bound = readPipelineProject(nextProject).agent;
              // Consistent with clicking a project card: the project and its bound agent are
              // updated in the same event, avoiding a temporary (new project, old agent)
              // WebShell mount that is immediately closed and reconnected, triggering an EPIPE.
              setSelected(nextProject);
              if (bound && bound !== agent) {
                setAgentRaw(bound);
              }
            }}
          >
            <option value="">{t("nav.noneSelected")}</option>
            {projects.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            className="tiny"
            style={{ marginLeft: 8 }}
            onClick={() => setSettingsOpen(true)}
            title={t("nav.globalSettings")}
          >
            ⚙ {t("nav.settings")}
          </button>
        </div>
      </div>

      <div className="main">
        <div className="tabs">
          <div
            className={`tab ${tab === "projects" ? "active" : ""}`}
            onClick={() => setTab("projects")}
          >
            {t("nav.project")}
          </div>
          <div
            className={`tab ${tab === "source" ? "active" : ""}`}
            onClick={() => setTab("source")}
          >
            {t("nav.source")}
          </div>
          <div
            className={`tab ${tab === "pipeline" ? "active" : ""}`}
            onClick={() => setTab("pipeline")}
          >
            {t("nav.pipeline")}
          </div>
        </div>

        {tab === "projects" && (
          <>
            <div className="card">
              <h3
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <span>{t("nav.projectList")}</span>
                <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <button
                    className="tiny primary"
                    onClick={() => setImportOpen(true)}
                    title={t("import.importProject")}
                  >
                    {t("import.plusImport")}
                  </button>
                  <button
                    className="icon-btn"
                    onClick={async (e) => {
                      const svg = e.currentTarget.querySelector("svg");
                      if (svg) {
                        // Remove it first, then re-add a frame later so the animation replays from the start.
                        svg.classList.remove("spin-once");
                        requestAnimationFrame(() => {
                          requestAnimationFrame(() => {
                            svg.classList.add("spin-once");
                          });
                        });
                      }
                      // Trigger the project list fade-in animation
                      setListPulse((n) => n + 1);
                      // Clear the current selection on manual refresh (avoid making users think
                      // "refresh" has no side effects, and match the intuition that refreshing
                      // returns to a clean state).
                      const wasSelected = selected;
                      setSelected("");
                      // Optimistically drop the just-disconnected project to idle: the frontend
                      // knows its own ws.close() sooner than the server does, so we don't wait
                      // for the server's close event before refetching the list.
                      if (wasSelected) {
                        setProjects((prev) =>
                          prev.map((p) =>
                            p.name === wasSelected &&
                            p.sessionState === "connected"
                              ? { ...p, sessionState: "idle" }
                              : p
                          )
                        );
                      }
                      // Wait a moment for the server to process the ws.close event,
                      // so the API doesn't return connected and overwrite the optimistic
                      // patch above.
                      await new Promise((r) => setTimeout(r, 600));
                      await refreshProjects();
                    }}
                    title={t("nav.refreshProjects")}
                    aria-label={t("nav.refreshProjects")}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89" />
                      <path d="M13.5 2.5v3h-3" />
                    </svg>
                  </button>
                </span>
              </h3>
              {projects.length === 0 ? (
                <div className="empty">
                  <div style={{ marginBottom: 12 }}>{t("project.noneImported")}</div>
                  <button
                    className="primary"
                    onClick={() => setImportOpen(true)}
                  >
                    {t("project.importFirst")}
                  </button>
                </div>
              ) : (
                <div
                  key={listPulse}
                  className="project-list refresh-fade"
                >
                  {projects.map((p) => {
                    const bound = readPipelineProject(p.name);
                    const boundAgent = bound?.agent;
                    const pipelineMeta = getPipelineType(bound?.type);
                    const pStatusMeta = PIPELINE_STATUS_META[p.pipelineStatus];
                    // Prefer the live session agent (from polling) over the
                    // bound agent, so the brand label follows the actual
                    // connected AI Agent instead of stale localStorage.
                    const shownAgent = p.sessionAgent || boundAgent;
                    return (
                    <div
                      key={p.name}
                      className={`project-item ${
                        p.name === selected ? "selected" : ""
                      }`}
                      onClick={() => {
                        // Select this project and switch to its bound agent (if any).
                        // Setting both in the same event callback lets React merge the two
                        // state updates into one render — avoiding the intermediate state
                        // of "selected changed but agent is still the old one", which would
                        // make WebShell mount the old combo first, then the new combo,
                        // resulting in two WS connections.
                        if (selected !== p.name) {
                          const bound = readPipelineProject(p.name).agent;
                          setSelected(p.name);
                          if (bound && bound !== agent) {
                            setAgentRaw(bound);
                          }
                        }
                        setTab("pipeline");
                      }}
                    >
                      <div className="project-item-head">
                        <div className="name">
                          <span title={p.path}>{p.name}</span>
                          <button
                            className="icon-btn folder-btn"
                            title={t("diff.viewSource")}
                            onClick={(e) => {
                              e.stopPropagation();
                              // Open this project's source browser. Follow the same
                              // selection + bound-agent switch logic as the card click.
                              if (selected !== p.name) {
                                const bound = readPipelineProject(p.name).agent;
                                setSelected(p.name);
                                if (bound && bound !== agent) {
                                  setAgentRaw(bound);
                                }
                              }
                              setTab("source");
                            }}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              width="15"
                              height="15"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M1.8 5.2A1.7 1.7 0 0 1 3.5 3.5h2.2c.45 0 .89.18 1.21.5l.9.9H12.5A1.7 1.7 0 0 1 14.2 7v4.4a1.7 1.7 0 0 1-1.7 1.7H3.5A1.7 1.7 0 0 1 1.8 11.6v-6.4z" />
                            </svg>
                          </button>
                        </div>
                        <div className="row-actions">
                          <button
                            className="icon-btn"
                            title={t("project.downloadZip")}
                            disabled={downloading === p.name}
                            onClick={(e) => {
                              e.stopPropagation();
                              downloadProject(p);
                            }}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              width="15"
                              height="15"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M8 2.5v7" />
                              <path d="M4.5 7 8 10.5 11.5 7" />
                              <path d="M2.5 13.5h11" />
                            </svg>
                          </button>
                          <button
                            className="icon-btn danger"
                            title={t("project.removeProject")}
                            onClick={(e) => {
                              e.stopPropagation();
                              setRemoveTarget(p.name);
                            }}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              width="15"
                              height="15"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M4 4l8 8" />
                              <path d="M12 4l-8 8" />
                            </svg>
                          </button>
                        </div>
                      </div>
                      <div className="status-list">
                        <div className="status-line">
                          <span className="status-label">
                            {shownAgent && AGENT_IDS.includes(shownAgent) ? (
                              <>
                                <span className="agent-chip">
                                  {brandIconSrc(shownAgent)}
                                </span>
                                {AGENT_LABELS[shownAgent]}:
                              </>
                            ) : (
                              // No bound agent: show a generic AI-bot glyph.
                              <>
                                <svg
                                  className="status-type-icon"
                                  viewBox="0 0 16 16"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.4"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                >
                                  <path d="M8 2v3" />
                                  <rect x="2.5" y="5" width="11" height="7" rx="2" />
                                  <circle cx="6.2" cy="8.5" r="1.1" />
                                  <circle cx="9.8" cy="8.5" r="1.1" />
                                </svg>
                                {t("agent.label")}:
                              </>
                            )}
                          </span>
                          {p.sessionState === "connected" && (
                            <span
                              className="status-value ok"
                              title={t("agent.alive")}
                            >
                              <span className="dot" />
                              {t("status.connected")}
                            </span>
                          )}
                          {p.sessionState === "idle" && (
                            <span
                              className="status-value warn"
                              title={t("agent.autoReaped5m")}
                            >
                              <span className="dot" />
                              {t("status.idle")}
                            </span>
                          )}
                          {(!p.sessionState || p.sessionState === "none") && (
                            <span
                              className="status-value"
                              title={t("agent.noSession")}
                            >
                              <span className="dot" />
                              {t("status.disconnected")}
                            </span>
                          )}
                        </div>
                        <div className="status-line">
                          <span className="status-label">
                            {pipelineMeta.id === "heterogeneity" ? (
                              // Heterogeneous twin: two offset execution bodies.
                              <svg
                                className="status-type-icon"
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <rect x="2.4" y="2.8" width="6.8" height="6.8" rx="1.3" />
                                <rect x="6.8" y="7" width="6.8" height="6.8" rx="1.3" />
                              </svg>
                            ) : (
                              // Stateless refactor: an execution body (hollow
                              // circle) with its state moved out to a separate
                              // storage block — the two are linked, not fused.
                              <svg
                                className="status-type-icon"
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <circle cx="4.6" cy="8" r="3.2" />
                                <line x1="7.8" y1="8" x2="10.4" y2="8" />
                                <rect x="10.4" y="5.4" width="3.6" height="5.2" rx="1" />
                              </svg>
                            )}
                            {t(pipelineMeta.label)}:
                          </span>
                          <span
                          className={`status-value ${pStatusMeta?.className || ""}`}
                          title={
                            pStatusMeta
                              ? p.pipelineProgress?.elapsedMs > 0
                                ? `${t(pStatusMeta.label)} (${t("pipeline.elapsedFor")} ${formatElapsedMs(p.pipelineProgress.elapsedMs)})`
                                : t(pStatusMeta.label)
                              : t("pipeline.status.notStarted")
                          }
                        >
                          <span className="dot" />
                          {pStatusMeta ? t(pStatusMeta.label) : t("pipeline.status.notStarted")}
                        </span>
                        </div>
                        {p.pipelineProgress && p.pipelineProgress.total > 0 && (
                          <div className="status-line">
                            <span className="status-label">
                              {/* Checklist with a check mark: per-stage progress. */}
                              <svg
                                className="status-type-icon"
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M2.5 4h7" />
                                <path d="M2.5 8h11" />
                                <path d="M2.5 12h5" />
                                <path d="M10.5 12l1.6 1.6 2.6-2.9" />
                              </svg>
                              {t("pipeline.stageProgress")}:
                            </span>
                            <div className="progress-dots">
                              {Array.from({ length: p.pipelineProgress.total }, (_, i) => {
                                const st = p.pipelineProgress.stages?.[i];
                                const stageDef = pipelineMeta.stages[i];
                                // Older backend payloads have no per-stage
                                // status; fall back to filled dots up to done.
                                const dotCls = st
                                  ? STAGE_DOT_CLASS[st.status] || ""
                                  : i < p.pipelineProgress.done
                                  ? "done"
                                  : "";
                                const tip =
                                  st && stageDef
                                    ? `${t(stageDef.label)}: ${
                                        t(STAGE_STATUS_LABEL[st.status] || "status.pending")
                                      }`
                                    : `${i + 1}/${p.pipelineProgress.total}`;
                                return (
                                  <span
                                    key={i}
                                    className={`progress-dot ${dotCls}`}
                                    title={tip}
                                  />
                                );
                              })}
                            </div>
                            <span className="status-value">
                              {p.pipelineProgress.done}/{p.pipelineProgress.total}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="project-item-meta">
                        <span
                          className="meta-time"
                          title={new Date(p.mtime).toLocaleString()}
                        >
                          {formatRelativeTime(p.mtime, t)}
                        </span>
                        {p.linked && (
                          <span
                            className="linked-badge"
                            title={t("project.linkedHint")}
                          >
                            {t("project.linked")}
                          </span>
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {tab === "pipeline" && (
          <PipelineWorkbench project={selected} toast={toast} onOpenShell={() => setShellOpen(true)} agent={agent} agentStatus={activeAgentStatus} startingNonce={startingNonce} ensureAgentConnected={ensureAgentConnected} />
        )}

        {tab === "source" && (
          <div className="card source-card">
            <SourceBrowser
              project={selected}
              projectPath={current?.path}
              toast={toast}
              onSendToAgent={sendToAgent}
            />
          </div>
        )}
      </div>

      <div
        className={`resizer${resizing ? " active" : ""}`}
        onMouseDown={onResizerMouseDown}
        title={t("nav.dragResizeSidebar")}
      />

      <div className="side">
        {selected ? (
          <>
            {[...mountedShells]
              .map((key) => {
                const sep = key.indexOf("::");
                if (sep < 0) return null;
                return {
                  key,
                  proj: key.slice(0, sep),
                  id: key.slice(sep + 2),
                };
              })
              // Only mount the single "currently selected project + currently selected agent" combo.
              // Switching projects unmounts the old project's WebShell → WS closes → server
              // clients hit zero → within IDLE_REAP_MS (see server/src/index.js) switching back
              // resumes via replay; after the timeout it reconnects through the CLI's -c flag.
              // Switching agent on the same project also unmounts the old agent and mounts the
              // new one; if the server session still exists it restores via replay, no new -c.
              .filter(
                (e) =>
                  e &&
                  e.proj === selected &&
                  e.id === agent &&
                  visibleAgents.some((a) => a.id === e.id)
              )
              .map(({ key, proj, id }) => (
                <div
                  key={key}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    flex: 1,
                    minHeight: 0,
                  }}
                >
                  <WebShell
                    ref={(inst) => {
                      if (inst) shellRefs.current[key] = inst;
                      else delete shellRefs.current[key];
                    }}
                    project={proj}
                    agent={id}
                    agents={visibleAgents}
                    onAgentChange={setAgent}
                    onStarting={() => {
                      // Only count start events for the active (project, agent), so a split
                      // session (during project/agent switches) can't wrongly disable the pipeline.
                      if (proj !== selected || id !== agent) return;
                      setStartingNonce((n) => n + 1);
                    }}
                    onStatus={(st) => {
                      // WebShell reports its own WS status. Immediately correct the current project's
                      // sessionState to match, so after F5 the first refreshProjects return won't
                      // show a brief flicker of "◌ idle → ● connected" because the server hasn't
                      // received the WS yet.
                      if (proj !== selected || id !== agent) return;
                      if (!selected) return;
                      setActiveAgentStatus(st);
                      const nextState =
                        st === "connected"
                          ? "connected"
                          : st === "connecting"
                          ? "idle"
                          : null;
                      if (!nextState) return;
                      setProjects((prev) =>
                        prev.map((p) =>
                          p.name === selected
                            ? { ...p, sessionState: nextState, sessionAgent: id }
                            : p
                        )
                      );
                    }}
                    onCollapse={() => setShellOpen(false)}
                    onBlocked={() => {
                      // Only handle blocked events bubbling up from the active (project, agent);
                      // a hidden instance theoretically won't receive user keystrokes anyway.
                      if (proj !== selected || id !== agent) return;
                      // Throttle so hammering Ctrl+C doesn't spam the toast.
                      if (blockedThrottleRef.current) return;
                      blockedThrottleRef.current = true;
                      setTimeout(() => {
                        blockedThrottleRef.current = false;
                      }, 1500);
                      toast(
                        t("agent.dangerKeyBlocked"),
                        "err"
                      );
                    }}
                    onNotify={({ kind, msg } = {}) => {
                      // Throttle so flapping connections don't spam the toast.
                      if (disconnectThrottleRef.current) return;
                      disconnectThrottleRef.current = true;
                      setTimeout(() => {
                        disconnectThrottleRef.current = false;
                      }, 2000);
                      toast(msg || t("agent.notification"), kind || "warn");
                    }}
                  />
                </div>
              ))}
            <div className="quick-input">
              <QuickInput onSend={(v) => activeShell()?.sendCommand(v)} />
            </div>
          </>
        ) : (
          <>
            <div className="side-header">
              <div>
                <strong>AI Agent</strong>{" "}
                <span className="status">[no project]</span>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {visibleAgents.length > 0 && (
                  <select
                    className="tiny"
                    value={agent || ""}
                    onChange={(e) => setAgent(e.target.value)}
                    title={t("agent.switchAgent")}
                  >
                    {visibleAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {(a.label || a.id) +
                          (a.available === false ? t("agent.notConfiguredSuffix") : "")}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  className="tiny"
                  title={t("agent.collapseSidebar")}
                  onClick={() => setShellOpen(false)}
                >
                  {t("common.collapse")}
                </button>
              </div>
            </div>
            <div className="empty" style={{ padding: 40 }}>
              {t('nav.selectOrImportProjectFirst')}
            </div>
          </>
        )}
      </div>

      {!shellOpen && (
        <button
          className="shell-expand-btn"
          onClick={() => setShellOpen(true)}
          title={t("agent.expandSidebar")}
          aria-label={t("nav.expandSidebar")}
        >
          AI Agent
        </button>
      )}

      {importOpen && (
        <div
          className="modal-backdrop"
          // No background-click-to-close: while typing a URL/path or waiting for a clone,
          // a mis-click on the backdrop shouldn't discard state. Close via the ✕ or Esc.
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={t("import.importProject")}
            // Same size as the "global settings" modal, so the Git tab's progress log doesn't
            // push the "import" button out of view.
            style={{
              maxWidth: "min(960px, 90vw)",
              width: "min(960px, 90vw)",
              height: "min(720px, 80vh)",
            }}
          >
            <div className="modal-header">
              <strong>{t("import.importProject")}</strong>
              <button
                className="icon-btn"
                onClick={() => setImportOpen(false)}
                title={t("common.close")}
                aria-label={t("common.close")}
              >
                <svg
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                >
                  <path d="M3 3l10 10M13 3L3 13" />
                </svg>
              </button>
            </div>
            <div
              className="modal-body"
              // Use a flex column so the inner ImportPanel can fill height:100%,
              // pinning the "import" button to the bottom-left corner.
              style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
            >
              <ImportPanel
                embedded
                onImported={async (name) => {
                  await refreshProjects();
                  setSelected(name);
                  setImportOpen(false);
                  // Stay on the current tab (project list); do not jump to the
                  // pipeline workbench so the newly imported project is visible.
                }}
                toast={toast}
              />
            </div>
          </div>
        </div>
      )}

      {removeTarget && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRemoveTarget(null);
          }}
        >
          <div
            className="modal confirm"
            role="dialog"
            aria-modal="true"
            aria-label={t("project.removeConfirmTitle")}
          >
            <div className="modal-header">
              <strong>{t("project.removeConfirmQ")}</strong>
              <button
                className="icon-btn"
                onClick={() => setRemoveTarget(null)}
                title={t("common.close")}
                aria-label={t("common.close")}
              >
                <svg
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                >
                  <path d="M3 3l10 10M13 3L3 13" />
                </svg>
              </button>
            </div>
            {(() => {
              const p = projects.find((x) => x.name === removeTarget);
              const isCopy = !(p && p.linked);
              const canConfirm = !isCopy || removeConfirmText === removeTarget;
              return (
                <>
                  <div className="modal-body">
                    {p && p.linked ? (
                      <>
                        {t("project.removeConfirmSymlink", { name: <strong>{removeTarget}</strong> })}
                      </>
                    ) : (
                      <>
                        <div style={{ marginBottom: 12 }}>
                          {t("project.removeConfirmCopy", { name: <strong>{removeTarget}</strong> })}
                        </div>
                        <div style={{ marginBottom: 6, color: "var(--text-muted)" }}>
                          {t("project.typeNameToConfirm", { name: <strong style={{ color: "var(--text)" }}>{removeTarget}</strong> })}
                        </div>
                        <input
                          type="text"
                          autoFocus
                          value={removeConfirmText}
                          onChange={(e) => setRemoveConfirmText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && canConfirm) {
                              const name = removeTarget;
                              setRemoveTarget(null);
                              removeProject(name);
                            }
                          }}
                          placeholder={removeTarget}
                        />
                      </>
                    )}
                  </div>
                  <div className="modal-footer">
                    <button onClick={() => setRemoveTarget(null)}>{t("common.cancel")}</button>
                    <button
                      className="danger"
                      disabled={!canConfirm}
                      onClick={() => {
                        const name = removeTarget;
                        setRemoveTarget(null);
                        removeProject(name);
                      }}
                    >
                      {t("project.remove")}
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsModal
          onClose={() => setSettingsOpen(false)}
          toast={toast}
          onConfigChanged={refreshAgents}
          theme={theme}
          onChangeTheme={changeTheme}
        />
      )}

      {toastMsg && (
        <div className={`toast ${toastMsg.kind || ""}`}>
          {toastMsg.msg}
        </div>
      )}
    </div>
  );
}

function QuickInput({ onSend }) {
  const { t } = useI18n();
  const [v, setV] = useState("");
  return (
    <>
      <input
        type="text"
        placeholder={t("agent.inputPlaceholder")}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && v.trim()) {
            onSend(v);
            setV("");
          }
        }}
      />
      <button
        disabled={!v.trim()}
        onClick={() => {
          onSend(v);
          setV("");
        }}
      >
        {t("agent.send")}
      </button>
    </>
  );
}

// Global settings modal. Values are persisted server-side to
// <repo>/.local-config.json, and injected as environment variables
// (ANTHROPIC_* / OPENAI_*) into every newly-launched PTY session — both
// Claude Code and OpenCode's providers consume those vars. Already-
// running terminals are NOT hot-updated (would break the TUI); the user
// has to reset the session to pick up new values.
//
// The API key is never re-fetched from the server in cleartext — only
// its masked preview + hasValue flag — so a user with browser devtools
// access cannot dump the raw secret. Base URL and model are considered
// non-sensitive and are returned as-is so the input can be pre-filled.
function SettingsModal({ onClose, toast, onConfigChanged, theme, onChangeTheme }) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState(null);
  // Tabs of the global settings modal. Currently offers "Models" (Anthropic / OpenAI key config)
  // and "Agents" (which Agents to enable). To add more features later (appearance, shortcuts,
  // etc.), add an entry to the TABS array and a render branch below — the SettingsModal
  // skeleton doesn't need to change.
  const TABS = [
    { id: "general", label: t("settings.general") },
    { id: "models", label: t("settings.models") },
    { id: "agents", label: t("settings.agents") },
    { id: "skills", label: t("skills.tab") },
  ];
  const [activeTab, setActiveTab] = useState("general");

  // Load/reload the config into this component. Has a notifyParent toggle:
  //   - **Initial load** when opening the modal: don't notify the parent, so setAgents
  //     doesn't change the visibleAgents reference → WebShell WS effect reruns → the
  //     terminal gets term.reset() once and the scrollbar jumps to the top.
  //   - After saving/changing config: notify, because the available / enabled flags
  //     may have changed and the sidebar dropdown must follow.
  const refresh = useCallback(
    async (notifyParent = false) => {
      const data = await api.getConfig();
      setInfo(data);
      if (notifyParent) onConfigChanged?.();
    },
    [onConfigChanged]
  );

  useEffect(() => {
    (async () => {
      try {
        await refresh(false);
      } catch (e) {
        toast(t("settings.configLoadFailed", { msg: e.message }), "err");
      } finally {
        setLoading(false);
      }
    })();
  }, [refresh, toast]);

  return (
    <div
      className="modal-backdrop"
      // Intentionally NO onClick-to-close here: users often mis-click
      // just outside the dialog while editing a long API key and would
      // otherwise lose their input. Close is only via the ✕ button in
      // the header or the Escape key (see the parent App's effect).
    >
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("nav.globalSettings")}
        // Fixed size so the modal doesn't jump around as different tabs vary in content.
        // Width 90vw (max 960px on large screens), height 80vh (max 720px on large screens),
        // letting the two provider sections of the "Models" tab breathe.
        style={{
          maxWidth: "min(960px, 90vw)",
          width: "min(960px, 90vw)",
          height: "min(720px, 80vh)",
        }}
      >
        <div className="modal-header">
          <strong>{t("nav.globalSettings")}</strong>
          <button
            className="icon-btn"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M3 3l10 10M13 3L3 13" />
            </svg>
          </button>
        </div>
        <div className="modal-body">
          {/* Reuse the main nav's .tabs / .tab styles to match the top tabs visually. */}
          <div className="tabs" role="tablist">
            {TABS.map((t) => {
              const active = t.id === activeTab;
              return (
                <div
                  key={t.id}
                  role="tab"
                  aria-selected={active}
                  tabIndex={0}
                  className={`tab ${active ? "active" : ""}`}
                  onClick={() => setActiveTab(t.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActiveTab(t.id);
                    }
                  }}
                >
                  {t.label}
                </div>
              );
            })}
          </div>
          {loading ? (
            <div className="empty" style={{ padding: 20 }}>{t("common.loading")}</div>
          ) : activeTab === "general" ? (
            <GeneralSection theme={theme} onChangeTheme={onChangeTheme} />
          ) : activeTab === "models" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <ProviderSection
                title="Anthropic"
                provider="anthropic"
                info={info?.anthropic}
                onSaved={() => refresh(true)}
                onTest={(payload) => api.testAnthropic(payload)}
                toast={toast}
                baseUrlPlaceholder="e.g. https://api.anthropic.com"
                modelPlaceholder={t("settings.enterModelId")}
                testTitle={t("settings.connectivityAnthropic")}
              />
              <ProviderSection
                title="OpenAI"
                provider="openai"
                info={info?.openai}
                onSaved={() => refresh(true)}
                onTest={(payload) => api.testOpenai(payload)}
                toast={toast}
                baseUrlPlaceholder={t("settings.urlHint")}
                modelPlaceholder={t("settings.enterModelId")}
                testTitle={t("settings.connectivityOpenAI")}
              />
            </div>
          ) : activeTab === "agents" ? (
            <AgentsSection
              enabledAgents={info?.enabledAgents}
              configurableAgents={info?.configurableAgents}
              onSaved={() => refresh(true)}
              toast={toast}
            />
          ) : activeTab === "skills" ? (
            <SkillsSection toast={toast} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

// The "basic settings" section in the "General" tab. The theme is controlled by
// App (persisted in the `app` JSON) and passed down — the dropdown only reports
// changes; language state lives in the shared i18n context.
function GeneralSection({ theme, onChangeTheme }) {
  const { t, lang, changeLang } = useI18n();
  const selectStyle = {
    width: 200,
    background: "var(--code-bg)",
    color: "var(--text)",
    border: "1px solid var(--border)",
    borderRadius: 6,
    padding: "6px 8px",
    fontSize: 13,
  };
  const rowStyle = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: "12px 0",
  };
  const labelStyle = {
    fontSize: 13,
    color: "var(--text)",
  };
  return (
    <section
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: "0 16px",
        background: "var(--bg-panel)",
      }}
    >
      <h4 style={{ margin: "14px 0 4px 0", fontSize: 14 }}>{t("settings.basics")}</h4>
      <div
        style={{
          ...rowStyle,
          borderTop: "1px solid var(--border)",
          marginTop: 10,
        }}
      >
        <div style={labelStyle}>{t("settings.theme")}</div>
        <select
          style={selectStyle}
          value={theme}
          onChange={(e) => onChangeTheme(e.target.value)}
        >
          <option value="dark">{t("settings.dark")}</option>
          <option value="light">{t("settings.light")}</option>
          <option value="auto">{t("settings.followSystem")}</option>
        </select>
      </div>
      <div
        style={{
          ...rowStyle,
          borderTop: "1px solid var(--border)",
        }}
      >
        <div style={labelStyle}>{t("settings.language")}</div>
        <select
          style={selectStyle}
          value={lang}
          onChange={(e) => changeLang(e.target.value)}
        >
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
        </select>
      </div>
    </section>
  );
}


// Agent enablement config section, parallel to ProviderSection — keeps local checkbox
// state and writes the enabledAgents array back via `PUT /api/config` on save.
// configurableAgents comes from the backend (agents let through by env vars): disabled
// agents (e.g. qwen, off by default) aren't shown in settings and can't be checked.
// Agent brand icons reference web/public/agents/<id>.svg (same set as the Agent dropdown).
// The white-background chip keeps opencode's black-and-white logo legible in dark mode.
// Agent ids this frontend knows how to render brand icons for (see AGENT_OPTIONS
// in AgentsSection — ids there must match these plus the backend allowlist).
// Project cards show the bound agent's icon by looking the id up in this set.
const AGENT_IDS = ["claude", "opencode", "kimi", "qwen"];
// Display names for the bound agent — must stay in sync with AGENT_OPTIONS labels
// in AgentsSection. Used by project cards to show "icon + agent name".
const AGENT_LABELS = {
  claude: "Claude Code",
  opencode: "OpenCode",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
};

function brandIconSrc(id) {
  return (
    <img
      className="agent-settings-icon"
      src={`/agents/${encodeURIComponent(id)}.svg`}
      alt=""
    />
  );
}

// Pipeline status id (English, from the server) -> display label key +
// status-value CSS modifier class. The polling payload carries only
// pipelineStatus; the card derives both text and pill color from it.
const PIPELINE_STATUS_META = {
  pending: { label: "pipeline.status.notStarted", className: "" },
  completed: { label: "status.completed", className: "completed" },
  running: { label: "status.running", className: "running" },
  paused: { label: "status.paused", className: "paused" },
  failed: { label: "status.failed", className: "failed" },
  "waiting-review": { label: "status.awaitingReview", className: "waiting-review" },
};

// Per-stage status → i18n key, used by the progress-dot tooltip on project
// cards. Unknown statuses degrade to the pending label rather than showing
// "undefined".
const STAGE_STATUS_LABEL = {
  pending: "status.pending",
  paused: "status.paused",
  running: "status.running",
  passed: "status.passed",
  failed: "status.failed",
  skipped: "status.skipped",
  ready: "status.ready",
  blocked: "status.blocked",
  waiting_review: "status.awaitingReview",
  regressing: "status.regressing",
  retrying: "status.retrying",
  rolling_back: "status.rollingBack",
};

// Per-stage status → dot color class for the project-card progress row.
// Colors: green=passed, red=failed/blocked, blue=running, orange=review/
// paused/skipped/rolling, hollow=pending and ready (a ready-but-unstarted
// stage shows as hollow, matching the rails' pending look). Missing entries
// degrade to the hollow default dot.
const STAGE_DOT_CLASS = {
  running: "st-running",
  passed: "st-passed",
  failed: "st-failed",
  blocked: "st-failed",
  waiting_review: "st-waiting",
  paused: "st-waiting",
  skipped: "st-waiting",
  regressing: "st-waiting",
  retrying: "st-waiting",
  rolling_back: "st-waiting",
};

// Relative time for the card footer (project mtime): "just now" under a
// minute, then minutes/hours/days ago. Falls back to an empty string when
// the timestamp is missing so old project payloads render nothing.
function formatRelativeTime(ms, t) {
  if (!ms) return "";
  let diff = Date.now() - ms;
  if (diff < 0) diff = 0;
  const min = 60e3;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return t("time.justNow");
  if (diff < hour) return t("time.minutesAgo", { n: Math.max(1, Math.floor(diff / min)) });
  if (diff < day) return t("time.hoursAgo", { n: Math.floor(diff / hour) });
  return t("time.daysAgo", { n: Math.floor(diff / day) });
}

// Compact elapsed time for the pipeline-status tooltip: "42s", "3m 12s", "1h 5m".
function formatElapsedMs(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function AgentsSection({ enabledAgents, configurableAgents, onSaved, toast }) {
  const { t } = useI18n();
  // Frontend-hardcoded agent list — labels are shown to users, ids go to the backend.
  // The backend applies an AGENTS allowlist filter, so ids here must match the server.
  const AGENT_OPTIONS = [
    {
      id: "claude",
      label: "Claude Code",
      note: t("settings.anthropicOnly"),
      // Claude brand icon (official sparkle outline), using official orange #D97757.
      icon: brandIconSrc("claude"),
    },
    {
      id: "opencode",
      label: "OpenCode",
      note: t("settings.agentAnthropicFirst"),
      // OpenCode brand icon (official nested-rectangle logo).
      icon: brandIconSrc("opencode"),
    },
    {
      id: "kimi",
      label: "Kimi Code",
      note: t("settings.agentOpenAIFirst"),
      // Kimi Code brand mark (Moonshot official logo).
      icon: brandIconSrc("kimi"),
    },
    {
      id: "qwen",
      label: "Qwen Code",
      note: t("settings.agentOpenAIFirst"),
      icon: brandIconSrc("qwen"),
    },
  ];
  // Only show agents the backend allows (configurableAgents). If the server doesn't send
  // this field, fall back to showing all — compatible with old backends / load failures.
  const visibleOptions = AGENT_OPTIONS.filter(
    (a) =>
      !Array.isArray(configurableAgents) ||
      configurableAgents.includes(a.id)
  );
  const initialSet = new Set(
    Array.isArray(enabledAgents)
      ? enabledAgents
      : visibleOptions.map((a) => a.id)
  );
  const [checked, setChecked] = useState(() => {
    const m = {};
    for (const a of visibleOptions) m[a.id] = initialSet.has(a.id);
    return m;
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // After the parent refresh completes, enabledAgents is re-passed in; reset the checked
  // state here so "close—reopen settings" shows the latest server state.
  useEffect(() => {
    const s = new Set(
      Array.isArray(enabledAgents)
        ? enabledAgents
        : visibleOptions.map((a) => a.id)
    );
    const m = {};
    for (const a of visibleOptions) m[a.id] = s.has(a.id);
    setChecked(m);
    setError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Array.isArray(enabledAgents) ? enabledAgents.join(",") : ""]);

  async function save() {
    const ids = visibleOptions.filter((a) => checked[a.id]).map((a) => a.id);
    if (ids.length === 0) {
      setError(t("settings.atLeastOneAgent"));
      return;
    }
    setError("");
    setSaving(true);
    try {
      await api.updateConfig({ enabledAgents: ids });
      toast(t("settings.savedAgentDropdown"));
      await onSaved?.();
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: 12,
        background: "var(--bg-panel)",
      }}
    >
      <h4 style={{ margin: "0 0 8px 0", fontSize: 14 }}>{t("settings.builtinAgents")}</h4>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {visibleOptions.map((a) => (
          <label
            key={a.id}
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              cursor: "pointer",
              fontSize: 13,
            }}
          >
            <input
              type="checkbox"
              checked={!!checked[a.id]}
              onChange={(e) =>
                setChecked((prev) => ({ ...prev, [a.id]: e.target.checked }))
              }
              style={{ marginTop: 3 }}
            />
            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span
                style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
              >
                {a.icon}
                <span>{a.label}</span>
              </span>
              {a.note && (
                <span
                  style={{
                    color: "var(--text-muted)",
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  {a.note}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginTop: 12,
        }}
      >
        <div
          style={{
            flex: 1,
            minHeight: 18,
            fontSize: 11,
            color: error ? "var(--danger)" : "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={error || ""}
        >
          {error}
        </div>
        <button
          className="tiny"
          onClick={save}
          disabled={saving}
          style={{
            minWidth: 64,
            boxSizing: "border-box",
            textAlign: "center",
            color: "var(--accent)",
            borderColor: "var(--accent)",
          }}
        >
          {saving ? t("common.saving") : t("common.save")}
        </button>
      </div>
    </section>
  );
}

// Skills management panel: lists all skills defined by SKILL.md in the global skills/ directory.
// - Manual creation (modal: id / description / instructions)
// - Upload from a zip / .skill file
// - Edit description / instructions (built-in editable, not deletable)
// - Enable / disable (writes disabledSkills, synced to existing projects' .claude/skills)
// - Delete (non-builtin only)
function SkillsSection({ toast }) {
  const { t } = useI18n();
  const [skills, setSkills] = useState([]);
  // Logical bundles from backend: [{ id, orchestrator, members: [] }].
  // Physical skill dirs stay flat; grouping only affects this management UI.
  const [bundles, setBundles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState(null); // { mode: "create"|"edit", skill? }
  const [pendingDelete, setPendingDelete] = useState(null); // skill obj
  // Pending enable/disable that breaks a bundle and needs confirmation:
  // { kind: "disableMember"|"enableBundle", skill }
  const [pendingToggle, setPendingToggle] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const { skills: list, bundles: defs } = await api.listSkills();
      setSkills(list || []);
      setBundles(Array.isArray(defs) ? defs : []);
    } catch (e) {
      toast(t("skills.loadFailed", { msg: e.message }), "err");
    }
  }, [toast]);

  useEffect(() => {
    (async () => {
      setLoading(true);
      await refresh();
      setLoading(false);
    })();
  }, [refresh]);

  // Persist the disabled list. idsToDisable / idsToEnable are applied on top
  // of the current config so one click can flip a skill together with its
  // orchestrator / member skills.
  async function persistDisabled(idsToDisable, idsToEnable) {
    const cfg = await api.getConfig();
    const cur = new Set(cfg.disabledSkills || []);
    for (const id of idsToDisable || []) cur.add(id);
    for (const id of idsToEnable || []) cur.delete(id);
    await api.updateConfig({ disabledSkills: [...cur] });
    await refresh();
  }

  function bundleOf(skill) {
    return bundles.find((b) => b.orchestrator === skill.id || b.members.includes(skill.id));
  }

  async function toggleEnabled(skill, next) {
    // Guard the orchestrator/member dependency: a one-shot bundle cannot run
    // with a disabled stage, nor does an orchestrator alone do useful work.
    const bundle = bundleOf(skill);
    if (bundle) {
      const byId = new Map(skills.map((s) => [s.id, s]));
      if (!next && bundle.members.includes(skill.id) && byId.get(bundle.orchestrator)?.enabled) {
        setPendingToggle({ kind: "disableMember", skill });
        return;
      }
      if (
        next &&
        skill.id === bundle.orchestrator &&
        bundle.members.some((m) => byId.get(m) && !byId.get(m).enabled)
      ) {
        setPendingToggle({ kind: "enableBundle", skill });
        return;
      }
    }
    try {
      await persistDisabled(next ? [] : [skill.id], next ? [skill.id] : []);
    } catch (e) {
      toast(e.message, "err");
    }
  }

  async function confirmToggle(extraIds) {
    if (!pendingToggle) return;
    const { kind, skill } = pendingToggle;
    const bundle = bundleOf(skill);
    setPendingToggle(null);
    try {
      if (kind === "disableMember") {
        // extraIds === undefined: keep orchestrator enabled; otherwise flip it too.
        await persistDisabled([skill.id, ...(extraIds || [])], []);
      } else {
        // enableBundle: extraIds lists members to re-enable alongside the orchestrator.
        await persistDisabled([], [skill.id, ...(extraIds || [])]);
      }
    } catch (e) {
      toast(e.message, "err");
    }
  }

  // Flat skill list -> bundle groups (in backend-declared order) followed by
  // one "custom" group for user-created / imported skills.
  const skillById = new Map(skills.map((s) => [s.id, s]));
  const groups = [];
  for (const b of bundles) {
    const items = [b.orchestrator, ...b.members]
      .map((id) => skillById.get(id))
      .filter(Boolean);
    if (items.length) {
      groups.push({
        key: `bundle:${b.id}`,
        bundleId: b.id,
        orchestratorId: b.orchestrator,
        items,
      });
    }
  }
  const customItems = skills.filter((s) => !s.bundle);
  if (customItems.length) {
    groups.push({ key: "custom", bundleId: null, orchestratorId: null, items: customItems });
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    try {
      await api.deleteSkill(pendingDelete.id);
      toast(t("skills.deleted", { id: pendingDelete.id }));
      setPendingDelete(null);
      await refresh();
    } catch (e) {
      toast(e.message, "err");
    }
  }

  return (
    <section
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: 12,
        background: "var(--bg-panel)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          // Align the "+ Create" button's bottom edge with the description text's bottom edge —
          // with only one button on the right, flex-end aligns it to the last line's baseline.
          alignItems: "flex-end",
          marginBottom: 12,
          gap: 12,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>
            {t("skills.tab")}
          </div>
          <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
            {t("skills.syncDisclaimer")}
            <strong> .claude/skills </strong>
            {t("skills.syncDisclaimerTail")}
          </div>
        </div>
        <button
          className="tiny"
          onClick={() => setModal({ mode: "create" })}
          style={{
            minWidth: 64,
            boxSizing: "border-box",
            textAlign: "center",
            color: "var(--accent)",
            borderColor: "var(--accent)",
          }}
        >
          {t("skills.plusCreate")}
        </button>
      </div>

      {loading ? (
        <div className="empty">{t("common.loading")}</div>
      ) : skills.length === 0 ? (
        <div className="empty">{t("skills.noSkillsHint")}</div>
      ) : (
        <div className="skill-groups">
          {groups.map((g) => (
            <div key={g.key} className="skill-group">
              <div className="skill-group-header">
                <span className="skill-group-title">
                  {g.bundleId
                    ? t(`skills.bundle.${g.bundleId}`, {}, g.bundleId)
                    : t("skills.bundle.custom")}
                </span>
                {g.bundleId && <span className="skill-group-hint">{t("skills.bundle.hint")}</span>}
              </div>
              <div className="skills-list">
                {g.items.map((s) => (
                  <div
                    key={s.id}
                    className={s.role === "orchestrator" ? "skill-card skill-card-primary" : "skill-card"}
                  >
                    <div className="skill-body">
                      <div className="skill-title">
                        <span>{s.name || s.id}</span>
                        {s.role === "orchestrator" && (
                          <span className="pill pill-accent">{t("skills.role.orchestrator")}</span>
                        )}
                        {s.role === "member" && <span className="pill">{t("skills.role.stage")}</span>}
                        {!s.role && s.builtin && <span className="pill">{t("skills.builtin")}</span>}
                      </div>
                      <div className="skill-desc" title={s.description}>
                        {s.description || (
                          <em style={{ color: "var(--text-muted)" }}>{t("skills.noDescription")}</em>
                        )}
                      </div>
                    </div>
                    <div className="skill-actions">
                      <label className="toggle" title={s.enabled ? t("status.enabled") : t("status.disabled")}>
                        <input
                          type="checkbox"
                          checked={!!s.enabled}
                          onChange={(e) => toggleEnabled(s, e.target.checked)}
                        />
                        <span className="slider" />
                      </label>
                      <button
                        className="icon-btn-plain"
                        title={t("common.edit")}
                        onClick={() => setModal({ mode: "edit", skill: s })}
                      >
                        <svg
                          viewBox="0 0 16 16"
                          width="16"
                          height="16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M8 3.5H3.5a1 1 0 0 0-1 1V12.5a1 1 0 0 0 1 1H11.5a1 1 0 0 0 1-1V8" />
                          <path d="M11.5 2.5l2 2L7.5 10.5l-2.5.5.5-2.5L11.5 2.5z" />
                        </svg>
                      </button>
                      <button
                        className="icon-btn-plain"
                        title={s.builtin ? t("skills.builtinCannotDelete") : t("common.delete")}
                        disabled={s.builtin}
                        onClick={() => setPendingDelete(s)}
                      >
                        <svg
                          viewBox="0 0 16 16"
                          width="16"
                          height="16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M3 4.5h10" />
                          <path d="M6.5 4.5V3a1 1 0 0 1 1-1h1a1 1 0 0 1 1 1v1.5" />
                          <path d="M4.5 4.5l.6 8.1a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.1" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {modal && (
        <SkillFormModal
          mode={modal.mode}
          skill={modal.skill}
          onClose={() => setModal(null)}
          onSaved={async () => {
            setModal(null);
            await refresh();
          }}
          toast={toast}
        />
      )}

      {pendingDelete && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPendingDelete(null);
          }}
        >
          <div className="modal confirm" role="dialog" aria-modal="true">
            <div className="modal-header">
              <strong>{t("skills.deleteQ")}</strong>
              <button
                className="icon-btn"
                onClick={() => setPendingDelete(null)}
                title={t("common.close")}
                aria-label={t("common.close")}
              >
                <svg
                  viewBox="0 0 16 16"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                >
                  <path d="M3 3l10 10M13 3L3 13" />
                </svg>
              </button>
            </div>
            <div className="modal-body">
              {t("skills.deleteConfirm", { id: <strong>{pendingDelete.id}</strong> })}
            </div>
            <div className="modal-footer">
              <button onClick={() => setPendingDelete(null)}>{t("common.cancel")}</button>
              <button className="danger" onClick={confirmDelete}>
                {t("common.delete")}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingToggle && (() => {
        const { kind, skill } = pendingToggle;
        const bundle = bundleOf(skill);
        const orch = bundle ? skills.find((s) => s.id === bundle.orchestrator) : null;
        const disabledMembers = bundle
          ? bundle.members.map((id) => skills.find((s) => s.id === id)).filter((s) => s && !s.enabled)
          : [];
        const nameOf = (s) => s?.name || s?.id || "";
        return (
          <div
            className="modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setPendingToggle(null);
            }}
          >
            <div className="modal confirm" role="dialog" aria-modal="true">
              <div className="modal-header">
                <strong>
                  {kind === "disableMember"
                    ? t("skills.toggle.disableMemberQ")
                    : t("skills.toggle.enableBundleQ")}
                </strong>
                <button
                  className="icon-btn"
                  onClick={() => setPendingToggle(null)}
                  title={t("common.close")}
                  aria-label={t("common.close")}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <path d="M3 3l10 10M13 3L3 13" />
                  </svg>
                </button>
              </div>
              <div className="modal-body">
                {kind === "disableMember"
                  ? t("skills.toggle.disableMemberConfirm", {
                      skill: <strong>{nameOf(skill)}</strong>,
                      orchestrator: <strong>{nameOf(orch)}</strong>,
                    })
                  : t("skills.toggle.enableBundleConfirm", {
                      orchestrator: <strong>{nameOf(skill)}</strong>,
                      members: <strong>{disabledMembers.map(nameOf).join(", ")}</strong>,
                    })}
              </div>
              <div className="modal-footer">
                <button onClick={() => setPendingToggle(null)}>{t("common.cancel")}</button>
                {kind === "disableMember" ? (
                  <>
                    <button onClick={() => confirmToggle()}>{t("skills.toggle.disableOnly")}</button>
                    <button className="danger" onClick={() => confirmToggle(bundle ? [bundle.orchestrator] : [])}>
                      {t("skills.toggle.disableWithOrchestrator")}
                    </button>
                  </>
                ) : (
                  <>
                    <button onClick={() => confirmToggle()}>{t("skills.toggle.enableOnly")}</button>
                    <button
                      onClick={() => confirmToggle(bundle ? bundle.members : [])}
                    >
                      {t("skills.toggle.enableWithMembers")}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
}

// Manual create / edit skill modal. In mode="create" id is editable and parseable from upload;
// in mode="edit" the id is fixed and only description and instructions can be changed.
function SkillFormModal({ mode, skill, onClose, onSaved, toast }) {
  const { t } = useI18n();
  const isEdit = mode === "edit";
  const [id, setId] = useState(skill?.id || "");
  const [description, setDescription] = useState(skill?.description || "");
  const [instructions, setInstructions] = useState(skill?.instructions || "");
  const [saving, setSaving] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [uploadedFile, setUploadedFile] = useState(null); // { name } for display only
  const [dragOver, setDragOver] = useState(false);
  const [preview, setPreview] = useState(false); // toggles the instructions area "edit / preview"
  const fileRef = useRef(null);
  // Parse markdown only when preview is open, to avoid parsing on every keystroke.
  const previewHtml = useMemo(
    () => (preview ? marked.parse(instructions || "") : ""),
    [preview, instructions]
  );

  // Close on ESC
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Upload + parse: call /api/skills/parse and backfill name / description / instructions
  // into the form. Persisting happens later via createSkill after the user clicks "Confirm".
  async function handleUpload(file) {
    if (!file) return;
    try {
      setParsing(true);
      const parsed = await api.uploadSkill(file);
      setId((prev) => prev || parsed.id || "");
      setDescription((prev) => prev || parsed.description || "");
      setInstructions((prev) => prev || parsed.instructions || "");
      setUploadedFile({ name: file.name });
      toast(t("skills.uploadParsedOk"));
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setParsing(false);
    }
  }

  async function save() {
    if (!isEdit) {
      if (!id.trim()) {
        toast(t("skills.enterName"), "err");
        return;
      }
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id.trim())) {
        toast(t("skills.namePatternHint"), "err");
        return;
      }
    }
    if (!description.trim()) {
      toast(t("skills.enterDescription"), "err");
      return;
    }
    if (!instructions.trim()) {
      toast(t("skills.enterInstructions"), "err");
      return;
    }
    setSaving(true);
    try {
      if (isEdit) {
        await api.updateSkill(skill.id, { description, instructions });
        toast(t("skills.savedId", { id: skill.id }));
      } else {
        await api.createSkill({
          id: id.trim(),
          description,
          instructions,
        });
        toast(t("skills.createdId", { id: id.trim() }));
      }
      onSaved?.();
    } catch (e) {
      toast(e.message, "err");
      setSaving(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      // Same as the global settings modal: no backdrop-click close, so a mis-click won't lose edits.
    >
      <div
        className="modal skill-form-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? t("skills.editSkill") : t("skills.createSkill")}
        // Exactly the same size as the "global settings" modal to keep visuals consistent.
        style={{
          maxWidth: "min(960px, 90vw)",
          width: "min(960px, 90vw)",
          height: "min(720px, 80vh)",
        }}
      >
        <div className="modal-header">
          <strong>{isEdit ? t("skills.editSkill") : t("skills.createSkill")}</strong>
          <button
            className="icon-btn"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M3 3l10 10M13 3L3 13" />
            </svg>
          </button>
        </div>
        <div
          className="modal-body"
          // flex column lets the "instructions" textarea fill the remaining viewport with flex:1,
          // so no scrollbar shows on open and the textarea takes the max height without scrolling.
          style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
        >
          {!isEdit && (
            <>
              <div
                className={`dropzone ${dragOver ? "dragover" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) handleUpload(f);
                }}
                onClick={() => (parsing ? null : fileRef.current?.click())}
              >
                {uploadedFile ? (
                  // After parsing, show the file name + a green success hint; the user can still
                  // click again to upload a new zip that overwrites the current content.
                  <>
                    <div className="dz-icon">📄</div>
                    <div className="dz-title">{uploadedFile.name}</div>
                    <div className="dz-desc" style={{ color: "var(--success)" }}>
                      ✓ {t("skills.uploadParsedOk")}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="dz-icon">📄</div>
                    <div className="dz-title">
                      {parsing ? t("skills.parsing") : t("skills.uploadForParsing")}
                    </div>
                    <div className="dz-desc">
                      {t("skills.uploadHint")}
                    </div>
                  </>
                )}
                <input
                  ref={fileRef}
                  type="file"
                  accept=".zip,.skill"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) handleUpload(f);
                  }}
                />
              </div>
              {/* Only show the "or create manually" divider before an upload is parsed — once
                  parsing completes, the form is already filled and the divider would be odd. */}
              {!uploadedFile && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    margin: "14px 0",
                    color: "var(--text-muted)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
                  <span>{t("skills.orCreateManually")}</span>
                  <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
                </div>
              )}
              <label className="form-label">
                <span className="req">*</span>{t("skills.name")}
              </label>
              <input
                type="text"
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder={t("skills.nameHint")}
                spellCheck={false}
              />
            </>
          )}
          {isEdit && (
            <>
              <label className="form-label">{t("skills.name")}</label>
              <input type="text" value={skill.id} disabled />
            </>
          )}
          <label className="form-label">
            <span className="req">*</span>{t("common.description")}
          </label>
          <textarea
            value={description}
            rows={3}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t("skills.whenToUseHint")}
          />
          <div
            className="md-editor"
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
            }}
          >
            <div className="md-editor-head">
              <label className="form-label" style={{ margin: 0 }}>
                <span className="req">*</span>{t("skills.instructions")}
              </label>
              <button
                type="button"
                className="tiny"
                onClick={() => setPreview((p) => !p)}
              >
                {preview ? t("common.edit") : t("common.preview")}
              </button>
            </div>
            {preview ? (
              instructions.trim() ? (
                <div
                  className="md-preview"
                  dangerouslySetInnerHTML={{ __html: previewHtml }}
                />
              ) : (
                <div className="md-preview md-preview-empty">
                  {t("skills.noContentEditor")}
                </div>
              )
            ) : (
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder={t("skills.behaviorHint")}
                // flex:1 + minHeight:0 lets the textarea take all remaining space in md-editor,
                // so preview / edit modes match in height without overflowing.
                style={{ flex: 1, minHeight: 0, resize: "none" }}
              />
            )}
          </div>
        </div>
        <div className="modal-footer">
          <button
            className="tiny"
            onClick={onClose}
            disabled={saving}
            style={{
              minWidth: 64,
              boxSizing: "border-box",
              textAlign: "center",
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            className="tiny"
            onClick={save}
            disabled={saving}
            style={{
              minWidth: 64,
              boxSizing: "border-box",
              textAlign: "center",
              color: "var(--accent)",
              borderColor: "var(--accent)",
            }}
          >
            {saving ? t("common.saving") : t("common.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}

// Config section for a single provider (Anthropic / OpenAI). All local state (inputs,
// save/test progress, test results) is maintained internally; the parent only fetches data.
// `provider` is used as the field prefix when PUTting to /api/config, e.g.
// `openai` → openaiApiKey / openaiBaseUrl / openaiModel.
function ProviderSection({
  title,
  provider,
  info,
  onSaved,
  onTest,
  toast,
  baseUrlPlaceholder,
  modelPlaceholder,
  testTitle,
}) {
  const { t } = useI18n();
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [revealKey, setRevealKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, msg }
  // Required-field validation error shown before saving. None of the three fields
  // (API base URL / key / model ID) may be empty — env-managed fields count as filled.
  const [saveError, setSaveError] = useState("");

  const keyInfo = info?.apiKey;
  const baseUrlInfo = info?.baseUrl;
  const modelInfo = info?.model;
  const keyIsEnvManaged = keyInfo?.source === "env";
  const baseUrlIsEnvManaged = baseUrlInfo?.source === "env";
  const modelIsEnvManaged = modelInfo?.source === "env";

  // Initial value of the key input = the server's masked preview (e.g. "sk-a…wxyz").
  // In password mode <input type=password> renders it as dots; in plaintext mode it
  // shows the masked text. The user can select/delete/replace it normally — any
  // difference from the initial value counts as a change synced on save; untouched skips.
  const initialKey = keyInfo?.hasValue ? keyInfo?.preview || "" : "";

  // Pre-fill inputs from the server info whenever it changes (initial load
  // + refill after save). The key input returns to "show server mask" state.
  useEffect(() => {
    setBaseUrlInput(baseUrlInfo?.value || "");
    setModelInput(modelInfo?.value || "");
    setApiKeyInput(initialKey);
    setRevealKey(false);
    setSaveError("");
    // Only reset when the underlying server data changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseUrlInfo?.value, modelInfo?.value, keyInfo?.hasValue, keyInfo?.preview]);

  async function save() {
    const baseFilled = baseUrlIsEnvManaged || !!baseUrlInput.trim();
    // "Filled" check for the key field: env-managed → filled; input untouched but
    // server already has a key → filled; otherwise based on whether the input is empty.
    const keyFilled = keyIsEnvManaged
      ? true
      : apiKeyInput === initialKey
        ? !!keyInfo?.hasValue
        : !!apiKeyInput.trim();
    const modelFilled = modelIsEnvManaged || !!modelInput.trim();
    const anyFilled = baseFilled || keyFilled || modelFilled;
    const allFilled = baseFilled && keyFilled && modelFilled;
    if (anyFilled && !allFilled) {
      const bits = [];
      if (!baseFilled) bits.push(t("settings.apiUrl"));
      if (!keyFilled) bits.push(t("settings.apiKey"));
      if (!modelFilled) bits.push(t("settings.modelId"));
      setSaveError(`${bits.join(t("common.joiner"))}${t("settings.areRequired")}`);
      return;
    }
    setSaveError("");
    setSaving(true);
    try {
      const patch = {};
      // Only sync the key when the input differs from the server's initial mask:
      //   - Value equals initialKey (untouched, or reverted by the user) → skip, don't touch backend
      //   - Empty value → treat as deleting the existing key
      //   - Any other value → update to that value
      // This prevents overwriting the backend's real key with the mask string when the
      // user only meant to change baseUrl / model and never touched the key field.
      if (apiKeyInput !== initialKey) {
        const trimmed = apiKeyInput.trim();
        patch[`${provider}ApiKey`] = trimmed || null;
      }
      if (!baseUrlIsEnvManaged)
        patch[`${provider}BaseUrl`] = baseUrlInput.trim() || null;
      if (!modelIsEnvManaged)
        patch[`${provider}Model`] = modelInput.trim() || null;
      await api.updateConfig(patch);
      toast(t("skills.savedSessionNote"));
      await onSaved?.();
    } catch (e) {
      toast(t("common.saveFailedMsg", { msg: e.message }), "err");
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    // Validate required fields in the frontend before testing — none may be empty (env-
    // managed fields count as filled, and an untouched key input with a stored server key
    // also counts as filled). Avoids sending empty values just to get an error back.
    const baseFilled = baseUrlIsEnvManaged || !!baseUrlInput.trim();
    const keyFilled = keyIsEnvManaged
      ? true
      : apiKeyInput === initialKey
        ? !!keyInfo?.hasValue
        : !!apiKeyInput.trim();
    const modelFilled = modelIsEnvManaged || !!modelInput.trim();
    if (!baseFilled || !keyFilled || !modelFilled) {
      const bits = [];
      if (!baseFilled) bits.push(t("settings.apiUrl"));
      if (!keyFilled) bits.push(t("settings.apiKey"));
      if (!modelFilled) bits.push(t("settings.modelId"));
      setTestResult({
        ok: false,
        msg: t("common.failedDetail", {
          detail: `${bits.join(t("common.joiner"))}${t("settings.areRequired")}`,
        }),
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      // The test uses the values currently in the inputs; the user needn't save first.
      //   - Base URL / model: always send the input values; env-managed fields are read
      //     by the backend from env, so the frontend simply omits them.
      //   - Key: if the input still shows the initial masked preview (untouched), we can't
      //     send the real value, so omit it and the backend falls back to the stored one;
      //     otherwise send the actual input content (including empty — to signal intent).
      const payload = {};
      if (apiKeyInput !== initialKey) {
        payload.apiKey = apiKeyInput.trim();
      }
      if (!baseUrlIsEnvManaged) {
        payload.baseUrl = baseUrlInput.trim();
      }
      if (!modelIsEnvManaged) {
        payload.model = modelInput.trim();
      }
      const r = await onTest(payload);
      if (r?.ok) {
        const bits = [];
        if (typeof r.elapsedMs === "number") bits.push(`${r.elapsedMs}ms`);
        if (r.model) bits.push(r.model);
        setTestResult({
          ok: true,
          msg: t("settings.connectedDetail", {
            detail: bits.length
              ? t("common.parenthesizedList", { list: bits.join(t("common.comma")) })
              : "",
          }),
        });
      } else {
        setTestResult({
          ok: false,
          msg: t("common.failedDetail", {
            detail: r?.error || t("common.unknown"),
          }),
        });
      }
    } catch (e) {
      setTestResult({ ok: false, msg: t("common.failedDetail", { detail: e.message }) });
    } finally {
      setTesting(false);
    }
  }

  const labelStyle = {
    display: "block",
    marginBottom: 4,
    color: "var(--text-muted)",
    fontSize: 12,
  };
  const inputStyle = {
    width: "100%",
    background: "var(--code-bg)",
    border: "1px solid var(--border)",
    color: "var(--text)",
    padding: "6px 8px",
    borderRadius: 4,
    fontFamily: "inherit",
    fontSize: 12,
  };
  const readOnlyHint = (
    <div style={{ fontSize: 11, color: "var(--warning)", marginTop: 4 }}>
      {t("settings.envProvided")}
    </div>
  );

  return (
    <section
      style={{
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: 12,
        background: "var(--bg-panel)",
      }}
    >
      <h4 style={{ margin: "0 0 12px 0", fontSize: 14 }}>{title}</h4>

      {/* Base URL */}
      <div style={{ marginBottom: 10 }}>
        <label style={labelStyle}>{t("settings.apiUrl")}</label>
        <input
          type="text"
          placeholder={baseUrlPlaceholder}
          value={baseUrlInput}
          onChange={(e) => {
            setBaseUrlInput(e.target.value);
            if (saveError) setSaveError("");
          }}
          disabled={baseUrlIsEnvManaged}
          style={inputStyle}
          autoComplete="off"
          spellCheck={false}
        />
        {baseUrlIsEnvManaged && readOnlyHint}
      </div>

      {/* API Key */}
      <div style={{ marginBottom: 10 }}>
        <label style={labelStyle}>{t("settings.apiKey")}</label>
        {keyIsEnvManaged ? (
          <>
            <input
              type="text"
              value={keyInfo?.preview || ""}
              readOnly
              disabled
              style={inputStyle}
            />
            {readOnlyHint}
          </>
        ) : (
          <div style={{ position: "relative" }}>
            <input
              type={revealKey ? "text" : "password"}
              value={apiKeyInput}
              placeholder={t("settings.enterApiKey")}
              onChange={(e) => {
                setApiKeyInput(e.target.value);
                if (saveError) setSaveError("");
              }}
              autoComplete="off"
              spellCheck={false}
              style={{
                ...inputStyle,
                paddingRight: 34,
              }}
            />
            <button
              type="button"
              onClick={() => setRevealKey((v) => !v)}
              title={revealKey ? t("common.hide") : t("common.show")}
              aria-label={revealKey ? t("common.hide") : t("common.show")}
              disabled={!apiKeyInput}
              style={{
                position: "absolute",
                right: 6,
                top: "50%",
                transform: "translateY(-50%)",
                background: "transparent",
                border: "none",
                padding: 2,
                cursor: !apiKeyInput ? "not-allowed" : "pointer",
                color: !apiKeyInput ? "var(--border)" : "var(--text-muted)",
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              {revealKey ? (
                <svg
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4z" />
                  <circle cx="8" cy="8" r="1.8" />
                  <path d="M2 2l12 12" />
                </svg>
              ) : (
                <svg
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4z" />
                  <circle cx="8" cy="8" r="1.8" />
                </svg>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Model */}
      <div style={{ marginBottom: 12 }}>
        <label style={labelStyle}>{t("settings.modelId")}</label>
        <input
          type="text"
          placeholder={modelPlaceholder}
          value={modelInput}
          onChange={(e) => {
            setModelInput(e.target.value);
            if (saveError) setSaveError("");
          }}
          disabled={modelIsEnvManaged}
          style={inputStyle}
          autoComplete="off"
          spellCheck={false}
        />
        {modelIsEnvManaged && readOnlyHint}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          marginTop: 4,
        }}
      >
        <div
          style={{
            flex: 1,
            minHeight: 18,
            fontSize: 11,
            color: saveError
              ? "var(--danger)"
              : testResult
                ? testResult.ok
                  ? "var(--success)"
                  : "var(--danger)"
                : "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={saveError || testResult?.msg || ""}
        >
          {testing
            ? t("settings.testing")
            : saveError || testResult?.msg || ""}
        </div>
        <button
          className="tiny"
          onClick={test}
          disabled={testing || saving}
          style={{
            minWidth: 64,
            boxSizing: "border-box",
            textAlign: "center",
          }}
          title={testTitle}
        >
          {testing ? t("settings.testing") : t("settings.test")}
        </button>
        <button
          className="tiny"
          onClick={save}
          disabled={saving}
          style={{
            minWidth: 64,
            boxSizing: "border-box",
            textAlign: "center",
            color: "var(--accent)",
            borderColor: "var(--accent)",
          }}
        >
          {saving ? t("common.saving") : t("common.save")}
        </button>
      </div>
    </section>
  );
}
