import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/core";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import java from "highlight.js/lib/languages/java";
import xml from "highlight.js/lib/languages/xml";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import yaml from "highlight.js/lib/languages/yaml";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import ini from "highlight.js/lib/languages/ini";
import lua from "highlight.js/lib/languages/lua";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
// highlight.js ships no toml grammar; toml files are approximated with the
// ini grammar (same set as `properties`) so the diff view still gets basic
// highlighting. The CodeMirror side keeps its dedicated cmToml grammar.
import { diffLines } from "diff";
import "highlight.js/styles/atom-one-dark.css";
import { api } from "./api";
import { authFetch } from "./auth.js";
import { formatDateTime } from "./Utils.jsx";
import { useI18n } from "./i18n";
// CodeMirror 6 inline source view / editor lives in SourceEditor.jsx; the
// highlight.js modules imported above still power the diff-view line
// highlighter in this file.
import SourceEditor from "./SourceEditor.jsx";

// The source tree width is persisted inside the shared global `app` JSON blob
// (the same single key App.jsx uses for the selected project / theme / ...).
// Kept as a small local copy of the helpers to avoid a circular dependency.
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

// Extension → language name. This dictionary is the single source of truth
// for the language set: one entry per extension, and the language values
// drive the highlight.js registration (HLJS_MODULES below) for the diff
// view; SourceEditor.jsx keys its own CodeMirror grammar map (LANG_EXT) off
// the same names, so both renderers always share the same set of language
// names. JVM/C-family languages without a dedicated grammar of their own
// fall back to a close relative (Kotlin/Scala → Java, C#/Objective-C → C++).
const EXT_LANG = {
  // Go
  go: "go",
  // JavaScript / TypeScript
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  // Python
  py: "python",
  pyi: "python",
  // Java / JVM
  java: "java",
  kt: "java",
  kts: "java",
  scala: "java",
  sc: "java",
  // C family
  c: "cpp",
  h: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cs: "cpp",
  m: "cpp",
  mm: "cpp",
  // Web
  html: "html",
  htm: "html",
  css: "css",
  // Markup / data
  xml: "xml",
  xsd: "xml",
  json: "json",
  jsonc: "json",
  // Shell / scripts / config
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  ini: "properties",
  conf: "properties",
  cfg: "properties",
  properties: "properties",
  toml: "toml",
  dockerfile: "dockerfile",
  rb: "ruby",
  rs: "rust",
  php: "php",
  md: "markdown",
  markdown: "markdown",
  lua: "lua",
  // protobuf schemas: Java-like grammar in both renderers
  proto: "java",
};

// highlight.js grammars keyed by the registered language name. The keys
// must cover every EXT_LANG value above (diff-line highlighting looks the
// language up by name); names without their own hljs grammar reuse a close
// one: `html` → xml, `properties`/`toml` → ini. Registration is cheap and
// idempotent, so it is run straight at import time.
const HLJS_MODULES = {
  go,
  javascript,
  typescript,
  python,
  java,
  xml,
  html: xml,
  json,
  bash,
  yaml,
  cpp,
  css,
  sql,
  toml: ini,
  dockerfile,
  properties: ini,
  ruby,
  rust,
  php,
  markdown,
  lua,
};
for (const [name, mod] of Object.entries(HLJS_MODULES)) {
  hljs.registerLanguage(name, mod);
}
function detectLang(filePath) {
  if (!filePath) return null;
  const base = filePath.split("/").pop() || "";
  // Extensionless well-known build files.
  if (/^Dockerfile(\.\w+)*$/.test(base)) return "dockerfile";
  const m = /\.([a-zA-Z0-9]+)$/.exec(filePath);
  if (!m) return null;
  return EXT_LANG[m[1].toLowerCase()] || null;
}
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Map normalized git status codes → tooltip + CSS class. Kept small
// because that vocabulary is defined server-side (see /git-status).
const GIT_STATUS_META = {
  M: { cls: "gs-M", label: "git.status.modified" },
  A: { cls: "gs-A", label: "git.status.added" },
  D: { cls: "gs-D", label: "git.status.deleted" },
  R: { cls: "gs-R", label: "git.status.renamed" },
  U: { cls: "gs-U", label: "git.status.conflicted" },
  "?": { cls: "gs-Q", label: "git.status.untracked" },
};

// Given a file → status map, compute a per-directory aggregate so that
// collapsed folders still show a badge when something inside them changed.
// We prefer the "highest severity" status: conflicted > deleted > modified
// > added > renamed > untracked.
const DIR_STATUS_PRIORITY = { U: 6, D: 5, M: 4, A: 3, R: 2, "?": 1 };
// Recursively walk the project tree and collect every directory path.
// Used by the "expand all" toolbar action. This intentionally loads the
// whole tree so that deeply nested directories can be expanded in one click.
async function collectAllDirPaths(project, entries, prefix = "") {
  const paths = new Set();
  for (const entry of entries || []) {
    if (entry.type !== "dir") continue;
    const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    paths.add(fullPath);
    try {
      const childData = await api.getTree(project, fullPath);
      const childPaths = await collectAllDirPaths(project, childData?.entries, fullPath);
      childPaths.forEach((p) => paths.add(p));
    } catch {
      // Skip children of directories that fail to load; the directory itself
      // stays expanded so the user sees what was reachable.
    }
  }
  return paths;
}

function buildDirStatus(files) {
  const dirMap = {};
  for (const [p, code] of Object.entries(files || {})) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const cur = dirMap[dir];
      if (
        !cur ||
        (DIR_STATUS_PRIORITY[code] || 0) > (DIR_STATUS_PRIORITY[cur] || 0)
      ) {
        dirMap[dir] = code;
      }
    }
  }
  return dirMap;
}

// Inline text input used by the tree's context menu for create/rename:
// Enter commits, Esc cancels. Clicking anywhere (blur) commits as soon as a
// name has been typed, otherwise it cancels. Autofocuses and pre-selects the
// current name on mount so a rename can be typed over. Click events are
// stopped from reaching the row beneath (which would otherwise toggle/select
// on every click inside the input).
function TreeNameInput({
  initialValue = "",
  placeholder = "",
  onCommit,
  onCancel,
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (initialValue) el.select();
  }, [initialValue]);
  return (
    <input
      ref={inputRef}
      className="tree-name-input"
      type="text"
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.stopPropagation();
          const v = value.trim();
          if (v) onCommit(v);
        } else if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onBlur={() => {
        const v = value.trim();
        if (v) onCommit(v);
        else onCancel();
      }}
    />
  );
}

// A single tree node. Children are fetched lazily on first expand and
// cached forever within this component instance.
function TreeNode({
  project,
  parentPath,
  entry,
  depth,
  selected,
  onSelect,
  fileStatus,
  dirStatus,
  expandedSet,
  toggleExpanded,
  onCtxMenu,
  editing,
  onSubmitEdit,
  onCancelEdit,
}) {
  const { t } = useI18n();
  const fullPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
  const isDir = entry.type === "dir";
  const isOpen = expandedSet.has(fullPath);
  const isSelected = !isDir && selected === fullPath;

  const [children, setChildren] = useState(null); // null = never loaded
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const status = isDir ? dirStatus[fullPath] : fileStatus[fullPath];
  const statusMeta = status ? GIT_STATUS_META[status] : null;
  // True when the inline create/rename input belongs at this node's spot:
  // renaming swaps the name inside the row, creating appends an input row at
  // the top of the target folder's child list (or the root list when the
  // target is the root, handled by SourceBrowser itself).
  const isRenaming = editing?.kind === "rename" && editing.path === fullPath;
  const isCreatingHere =
    isDir && editing?.kind !== "rename" && editing?.dirPath === fullPath;

  const loadChildren = useCallback(async () => {
    if (children !== null || loading) return;
    setLoading(true);
    setErr("");
    try {
      const d = await api.getTree(project, fullPath);
      setChildren(d.entries || []);
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }, [project, fullPath, children, loading]);

  // Auto-load children on mount if we're already marked as expanded.
  // This is what makes "refresh" preserve the visible tree state: the
  // parent bumps a `treeReloadKey` to remount every node so per-node
  // caches are dropped, but expandedSet is kept — so newly-mounted
  // directories that were open before immediately re-fetch instead of
  // silently showing nothing.
  useEffect(() => {
    if (isDir && isOpen && children === null && !loading) {
      loadChildren();
    }
    // We intentionally only run this on mount / when isOpen flips;
    // loadChildren guards against duplicate fetches on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDir, isOpen]);

  function onClick() {
    if (isDir) {
      toggleExpanded(fullPath);
      // isOpen reflects state *before* toggle, so load when currently closed.
      if (!isOpen) loadChildren();
    } else {
      onSelect(fullPath);
    }
  }

  return (
    <div className="tree-node">
      <div
        className={`tree-row${isSelected ? " selected" : ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={onClick}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onCtxMenu?.(e, entry, fullPath);
        }}
        title={fullPath}
      >
        <span className="tree-caret">{isDir ? (isOpen ? "▾" : "▸") : ""}</span>
        <span className={`tree-icon ${isDir ? "dir" : "file"}`}>
          {isDir ? "📁" : "📄"}
        </span>
        {isRenaming ? (
          <TreeNameInput
            initialValue={entry.name}
            placeholder={t("source.newName")}
            onCommit={onSubmitEdit}
            onCancel={onCancelEdit}
          />
        ) : (
          <span className="tree-name">{entry.name}</span>
        )}
        {statusMeta && (
          <span
            className={`gs-badge ${statusMeta.cls}`}
            title={t(statusMeta.label)}
          >
            {status}
          </span>
        )}
      </div>
      {isDir && isOpen && (
        <div className="tree-children">
          {isCreatingHere && (
            <div
              className="tree-row tree-row-input"
              style={{ paddingLeft: 8 + (depth + 1) * 14 }}
            >
              <TreeNameInput
                placeholder={
                  editing.kind === "create-dir" ? t("source.directoryName") : t("source.fileName")
                }
                onCommit={onSubmitEdit}
                onCancel={onCancelEdit}
              />
            </div>
          )}
          {loading && (
            <div
              className="tree-msg"
              style={{ paddingLeft: 8 + (depth + 1) * 14 }}
            >
              {t("common.loading")}
            </div>
          )}
          {err && (
            <div
              className="tree-msg tree-err"
              style={{ paddingLeft: 8 + (depth + 1) * 14 }}
            >
              {err}
            </div>
          )}
          {children &&
            children.length === 0 &&
            !loading &&
            !err &&
            !isCreatingHere && (
              <div
                className="tree-msg"
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
              >
                {t("source.emptyDirectory")}
              </div>
            )}
          {children &&
            children.map((child) => (
              <TreeNode
                key={fullPath + "/" + child.name}
                project={project}
                parentPath={fullPath}
                entry={child}
                depth={depth + 1}
                selected={selected}
                onSelect={onSelect}
                fileStatus={fileStatus}
                dirStatus={dirStatus}
                expandedSet={expandedSet}
                toggleExpanded={toggleExpanded}
                onCtxMenu={onCtxMenu}
                editing={editing}
                onSubmitEdit={onSubmitEdit}
                onCancelEdit={onCancelEdit}
              />
            ))}
        </div>
      )}
    </div>
  );
}

// hljs helper: highlight a single line of source with a given language,
// falling back to escaped text if hljs errors. Used by both FileViewer
// and DiffView so their coloring is consistent.
function highlightLine(line, lang) {
  if (!lang) return escapeHtml(line);
  try {
    return hljs.highlight(line, { language: lang, ignoreIllegals: true })
      .value;
  } catch {
    return escapeHtml(line);
  }
}

// Split into lines but keep an empty trailing line if the string ends
// with a newline — that way diffs of files with different final-newline
// state don't lose data. We normalize CRLF → LF up-front so the diff
// isn't dominated by line-ending noise on Windows checkouts.
function splitLines(s) {
  if (s == null) return [];
  const normalized = s.replace(/\r\n?/g, "\n");
  const parts = normalized.split("\n");
  // If it ends with a newline, `split` gives us a trailing "" — drop it
  // because we render lines individually and the trailing empty just
  // looks like a phantom blank line.
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

// Compute a list of unified-diff rows { kind, oldNo, newNo, text } from
// (oldContent, newContent). kind ∈ {"context","add","del"}. Line numbers
// are 1-based; the counterpart side is null when the line is add/del.
function buildDiffRows(oldContent, newContent) {
  const parts = diffLines(oldContent ?? "", newContent ?? "");
  const rows = [];
  let oldNo = 1;
  let newNo = 1;
  for (const part of parts) {
    // `part.value` is the raw substring; splitLines handles the trailing
    // newline correctly so we never emit a phantom blank row.
    const lines = splitLines(part.value);
    for (const line of lines) {
      if (part.added) {
        rows.push({ kind: "add", oldNo: null, newNo: newNo++, text: line });
      } else if (part.removed) {
        rows.push({ kind: "del", oldNo: oldNo++, newNo: null, text: line });
      } else {
        rows.push({
          kind: "context",
          oldNo: oldNo++,
          newNo: newNo++,
          text: line,
        });
      }
    }
  }
  return rows;
}

// Inline diff renderer. Rows for context/added/removed are all shown in
// the natural order (unified view), with two gutter columns for old/new
// line numbers and a `+`/`-`/` ` marker. Syntax highlighting is applied
// per-line so + / - color survives.
function DiffView({
  project,
  filePath,
  wrap,
  reloadKey,
  draftContent,
  onSummary,
  // Whether the project is a git repo (from /git-status). undefined until the
  // status loads; only a definite `false` skips the fetch below — for a
  // non-git project (zip import etc.) there is no HEAD side to diff against
  // and the server answers git-diff with both sides null, so don't even send
  // the request.
  gitIsRepo,
  // Worktree content (what /source just served). For a clean tracked file the
  // server reports status "C" and omits BOTH sides (they equal HEAD), so this
  // content IS the HEAD baseline — use it to keep the diff / gutter meaningful.
  fallbackContent,
}) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  // File the current `data` belongs to; only blank the view + clear the
  // summary when the file changes, so reloadKey bumps (after a save)
  // refresh silently instead of flashing "Loading…".
  const fetchedFileRef = useRef(null);

  // Fetch HEAD-vs-worktree once per file (on open / explicit refresh).
  useEffect(() => {
    if (!project || !filePath) return;
    if (gitIsRepo === false) {
      // Not a git repo: the diff view is unreachable anyway (the mode
      // toggle only appears for files that show up in git-status), this
      // guard just prevents the hidden edit-session copy from requesting.
      setLoading(false);
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr("");
    if (fetchedFileRef.current !== filePath) {
      setData(null);
      onSummary?.(null); // clear any stale summary for the previous file
      fetchedFileRef.current = filePath;
    }
    api
      .getGitDiff(project, filePath, reloadKey)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setErr(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project, filePath, reloadKey, onSummary, gitIsRepo]);

  const lang = useMemo(() => detectLang(filePath), [filePath]);

  // In edit mode the "new" side is the in-editor draft, not the on-disk
  // bytes; swap it in so the diff preview reflects unsaved edits live
  // without re-fetching git on every keystroke. For a clean file (status
  // "C") the server shipped neither side — the worktree content is
  // byte-identical to HEAD, so fall back to it for both (the draft, when
  // present, overrides the new side as usual).
  const effective = useMemo(() => {
    if (!data) return null;
    const fallback = data.status === "C" ? (fallbackContent ?? null) : null;
    const oldS = data.oldContent != null ? data.oldContent : fallback;
    const newS =
      draftContent != null
        ? draftContent
        : data.newContent != null
          ? data.newContent
          : fallback;
    if (oldS === data.oldContent && newS === data.newContent && !draftContent)
      return data;
    return { ...data, oldContent: oldS, newContent: newS };
  }, [data, draftContent, fallbackContent]);

  const rows = useMemo(() => {
    if (!effective || effective.binary || effective.tooLarge) return null;
    return buildDiffRows(effective.oldContent, effective.newContent);
  }, [effective]);

  // Aggregate counts for the toolbar so users see "+12 −3" at a glance.
  const counts = useMemo(() => {
    if (!rows) return null;
    let add = 0;
    let del = 0;
    for (const r of rows) {
      if (r.kind === "add") add++;
      else if (r.kind === "del") del++;
    }
    return { add, del };
  }, [rows]);

  // Report the diff summary (+/- counts, status, mtime) to the toolbar so
  // it can be shown right after the "Diff" button instead of at the top of
  // the diff body. `null` clears the toolbar slot.
  useEffect(() => {
    if (!effective || effective.binary || effective.tooLarge || !counts) {
      onSummary?.(null);
      return;
    }
    onSummary?.({
      add: counts.add,
      del: counts.del,
      status: effective.status || "M",
      mtime: effective.mtime,
      isPreview: draftContent != null,
    });
  }, [effective, counts, draftContent, onSummary]);

  if (err)
    return (
      <div className="src-viewer-msg src-viewer-err">
        {t("common.readFailed", { err })}
      </div>
    );
  if (loading && !effective)
    return <div className="src-viewer-msg">{t("common.loading")}</div>;
  if (!effective) return null;
  if (effective.binary)
    return (
      <div className="src-viewer-msg">{t("diff.binaryNoPreview")}</div>
    );
  if (effective.tooLarge)
    return (
      <div className="src-viewer-msg">
        {t(
          "diff.fileTooLarge",
          { size: effective.size, limit: effective.limit }
        )}
      </div>
    );
  // Only meaningful rows are add/del; an all-context render (old === new)
  // is the same as saying "no difference" — show that instead of dumping
  // the whole file as green/gray context lines. An empty file has no rows
  // at all, which hits the same branch.
  if (
    !rows ||
    rows.length === 0 ||
    (counts && counts.add === 0 && counts.del === 0)
  )
    return <div className="src-viewer-msg">{t("source.noDiffHead")}</div>;

  return (
    <pre className={`src-viewer-pre src-diff-pre hljs${wrap ? " wrap" : ""}`}>
        {rows.map((r, i) => (
          <div
            key={i}
            className={`src-line src-diff-line src-diff-${r.kind}`}
          >
            <span className="src-ln src-diff-ln-old">
              {r.oldNo ?? ""}
            </span>
            <span className="src-ln src-diff-ln-new">
              {r.newNo ?? ""}
            </span>
            <span className="src-diff-marker">
              {r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}
            </span>
            <span
              className="src-code"
              dangerouslySetInnerHTML={{
                __html: highlightLine(r.text, lang) || " ",
              }}
            />
          </div>
        ))}
      </pre>
  );
}

// Right-hand pane: fetches the whole file and renders it with a read-only
// CodeMirror view (same renderer/theme as the editor). Files larger than
// the server's 2MB cap fail with an explicit error, which we surface as-is.
// When `hasChanges` is true (the file appears in git-status), the toolbar
// exposes a "Content / Changes" toggle so users can pull up an in-line diff
// against HEAD without leaving the viewer.
function FileViewer({
  project,
  filePath,
  hasChanges,
  // Whether the project is a git repo (from /git-status). undefined until the
  // status loads; only a definite `false` gates the git-diff request below.
  gitIsRepo,
  reloadKey: externalReloadKey = 0,
  onSaved,
  onSelect,
  toast,
  editMode = false,
  onEditModeToggle,
  // View mode preference lifted to SourceBrowser and persisted inside its
  // `sourceBrowser_<project>` object (one value for the whole project, not
  // per file). `initialMode` seeds this viewer on mount; `onModeChange`
  // reports a *reliable* mode decision (user toggle, or a file switch once
  // git status is known) so the parked preference is never polluted by the
  // transient "content" seen before git status finishes loading.
  initialMode = "",
  onModeChange,
  onSendToAgent,
  // Wrap preference lifted to SourceBrowser so it survives refresh
  // (stored in the same `sourceBrowser_<project>` object as view mode).
  wrapPref = true,
  onWrapChange,
}) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [wrap, setWrap] = useState(wrapPref);
  // View mode. `initialMode` restores the last-saved choice so a tab switch
  // or refresh (both unmount this viewer) keeps the same view. hasChanges is
  // not consulted when a preference exists, because git status loads
  // asynchronously and is still empty on the very first render. In edit
  // mode the default is always the source view — you edit code, you don't
  // review diffs; the diff stays reachable through the mode toggle.
  const [mode, setMode] = useState(
    editMode ? "content" : initialMode || (hasChanges ? "diff" : "content")
  ); // "content" | "diff"
  // Edit session: CodeMirror owns the document + its undo/redo stack and
  // stays mounted until the user saves/cancels (no re-mount, no rewriting
  // of the value mid-session, otherwise the undo stack would be lost).
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null); // working copy while editing
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  // Confirm dialog (dangerous actions): { title, message, confirmLabel,
  // danger, onConfirm, onCancel }. Rendered with the app-wide modal styles
  // so it matches the rest of the UI instead of window.confirm.
  const [confirm, setConfirm] = useState(null);
  // One-shot flag: the file was just switched while in edit mode, so once
  // its content loads we auto-enter the editor (read-only mode skips this).
  const [pendingAutoEdit, setPendingAutoEdit] = useState(false);
  const prevEditModeRef = useRef(editMode);
  // Diff summary reported by DiffView, shown in the toolbar after "Diff".
  const [diffSummary, setDiffSummary] = useState(null);
  // Baseline driving the git-change gutter in BOTH the read-only "content"
  // view and the live editor: the git HEAD content of the file, diffed by the
  // gutter field against the current bytes so the editor shows every change
  // relative to HEAD. Null when unavailable (non-git repo, too large /
  // binary, or untracked) so the gutter stays marker-free.
  const [gitBaseline, setGitBaseline] = useState(null);
  const gitBaselineFileRef = useRef(null);
  // Effective reload key: whenever the parent bumps its "refresh all"
  // counter we re-fetch too. We keep a stable dependency name below so
  // both the content-view and DiffView see the same signal.
  const reloadKey = externalReloadKey;
  // File the draft belongs to, so a mid-edit file switch can ask before
  // discarding unsaved work.
  const prevFileRef = useRef(filePath);
  // File the user is trying to switch to while an edit is unsaved; the
  // switch is applied only after the user accepts the confirm dialog.
  const pendingFileRef = useRef(null);
  // File the current `data` belongs to; used to blank the view only when
  // the file changes (not on reloadKey bumps after a save).
  const fetchedFileRef = useRef(null);
  // Baseline ("last saved") content. `dirty` is derived by comparing the
  // draft against this, so undoing all the way back clears the unsaved
  // marker — same behavior as VS Code.
  const baselineRef = useRef(null);

  // Git status loads asynchronously, so right after mount (or after the
  // selection is restored from the saved state) `hasChanges` is still false
  // and the file switch below may force the viewer to "content". Once git
  // status arrives, switch changed files to the diff view — unless the user
  // explicitly chose "content" before (that choice is parked in SourceBrowser
  // and reaches us as `initialMode`, so it is always respected). No state is
  // written here: this only corrects the transient mount-time decision.
  useEffect(() => {
    // Edit mode reviews code, not diffs: leave the source view alone even
    // once git status arrives. Only the read-only mode uses this correction,
    // and it must never fight an active edit session — startEdit sets its
    // own mode, otherwise a manual "编辑" entry from the diff view would be
    // yanked back to the diff a frame later.
    if (editMode || editing) return;
    if (!project || !filePath || !hasChanges) return;
    // git status just arrived for a changed file and the user has no parked
    // preference yet: park the auto-diff decision so `mode` in localStorage
    // is not left empty and refresh restores the same view.
    if (!initialMode) onModeChange?.("diff");
    if (mode === "content" && initialMode !== "content") setMode("diff");
  }, [hasChanges, mode, initialMode, project, filePath, editMode, editing]);

  // Drop any in-progress edit and (re)initialize the view for the target
  // file: modified files open on the diff view, unchanged files on content.
  // The very first file (mount / saved-selection restore) keeps whatever view
  // mode was seeded on mount — file switches that happen after git status has
  // loaded decide the mode here and report it upward for persistence.
  function finalizeFileSwitch(target) {
    pendingFileRef.current = null;
    setEditing(false);
    setDraft(null);
    setDirty(false);
    setSaveErr("");
    // Clear the stale diff summary so a new file never flashes the old one.
    setDiffSummary(null);
    baselineRef.current = null;
    const isInitialFile = !prevFileRef.current;
    if (!isInitialFile) {
      // Edit mode always lands on the source view so the editor is ready;
      // not reported upward, because the edit-mode default must not
      // overwrite the preference parked by the read-only reviewer.
      const next = editMode ? "content" : hasChanges ? "diff" : "content";
      setMode(next);
      if (!editMode) onModeChange?.(next);
    }
    setPendingAutoEdit(editMode);
    prevFileRef.current = target;
  }

  // When switching files, drop (with confirmation) any in-progress edit,
  // then reset the view based on whether the new file has git changes.
  // Note: mode is decided ONLY here (on file switch), so saving or
  // cancelling never yanks the user off the current view.
  useEffect(() => {
    if (
      prevFileRef.current === filePath ||
      pendingFileRef.current === filePath
    )
      return;
    const prev = prevFileRef.current;
    if (dirty) {
      // Defer the switch: show the confirm dialog; the user either discards
      // the unsaved edit (finalizeFileSwitch) or stays on the old file.
      pendingFileRef.current = filePath;
      setConfirm({
        title: t("source.discardChangesQ"),
        message: t("source.unsavedSwitchDiscard"),
        confirmLabel: t("common.discard"),
        danger: true,
        onConfirm: () => finalizeFileSwitch(filePath),
        onCancel: () => {
          pendingFileRef.current = null;
          onSelect(prev);
        },
      });
      return;
    }
    finalizeFileSwitch(filePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, dirty, onSelect]);

  useEffect(() => {
    if (!project || !filePath) {
      setData(null);
      setErr("");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr("");
    // Keep the current content visible on reloadKey bumps (e.g. right after
    // a save); only blank it when the file itself changes, so the view
    // silently refreshes instead of flashing "Loading…".
    if (fetchedFileRef.current !== filePath) {
      setData(null);
      fetchedFileRef.current = filePath;
    }
    api
      .getSource(project, filePath, 1, 1, 0, true)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setErr(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project, filePath, reloadKey]);

  const lang = useMemo(() => detectLang(filePath), [filePath]);

  const view = useMemo(() => {
    if (!data) return null;
    // Syntax highlighting + line numbers are handled by the read-only
    // CodeMirror view below; only the plain lines are needed here.
    return { lines: data.lines, startLine: data.startLine };
  }, [data]);

  // Fetch the git HEAD content of the file once and store it as the gutter
  // baseline. Both the read-only view and the editor diff this HEAD version
  // against the current bytes, so the gutter shows ALL changes relative to
  // HEAD — including the ones already present when editing started (VS Code
  // semantics), not just this edit session's deltas. Refetched on reloadKey
  // bumps (post-save) and file switches. Non-git / untracked and too-large /
  // binary files keep a marker-free gutter (baseline stays null).
  useEffect(() => {
    if (!project || !filePath || !view) return;
    let cancelled = false;
    // Not a git repo (zip import etc.): there is no HEAD baseline to show and
    // the server answers git-diff with both sides null — skip the request
    // entirely. `gitIsRepo` stays undefined until git-status lands, so only a
    // definite "no" gates here; repo projects keep the fetch as before.
    if (gitIsRepo === false) {
      setGitBaseline(null);
      return;
    }
    const mine = `${project}:${filePath}`;
    if (gitBaselineFileRef.current !== mine) {
      setGitBaseline(null);
      gitBaselineFileRef.current = mine;
    }
    (async () => {
      try {
        const d = await api.getGitDiff(project, filePath, reloadKey);
        if (cancelled) return;
        if (d.binary || d.tooLarge || d.oldContent == null) {
          // Exception: a clean tracked file answers "C" with both sides
          // null (they equal HEAD) — the worktree lines ARE the baseline,
          // so use them to keep the gutter meaningful while editing.
          if (d.status === "C" && view) {
            setGitBaseline(view.lines.join("\n"));
            return;
          }
          setGitBaseline(null); // nothing sane to diff against
          return;
        }
        setGitBaseline(d.oldContent);
      } catch {
        if (!cancelled) setGitBaseline(null); // not a git repo etc.
      }
    })();
    return () => {
      cancelled = true;
    };
    // `view` re-created after save/reloadKey refetches; re-fetch then too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, filePath, reloadKey, view, gitIsRepo]);

  function startEdit() {
    if (!view || editing) return;
    const content = view.lines.join("\n");
    setDraft(content);
    // Record the baseline: dirty is derived by comparing the draft against
    // this, so entering the editor starts clean.
    baselineRef.current = content;
    setDirty(false);
    setSaveErr("");
    setMode("content"); // show the editor immediately; diff stays reachable
    setEditing(true);
  }

  function cancelEdit() {
    if (dirty) {
      setConfirm({
        title: t("source.discardChangesQ"),
        message: t("source.unsavedDiscardQ"),
        confirmLabel: t("common.discard"),
        danger: true,
        onConfirm: () => {
          setEditing(false);
          setDraft(null);
          setDirty(false);
          setSaveErr("");
          baselineRef.current = null;
        },
      });
      return;
    }
    setEditing(false);
    setDraft(null);
    setDirty(false);
    setSaveErr("");
    baselineRef.current = null;
  }

  // Warn before a page refresh / close while the edit session has unsaved
  // changes. Cancelling the browser dialog keeps the tab alive, so the
  // draft is preserved instead of being silently wiped.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  async function handleSave() {
    if (!project || !filePath || draft == null || saving) return;
    setSaving(true);
    setSaveErr("");
    try {
      await api.saveSource(project, filePath, draft);
      if (!editMode) {
        // Read-only session (manual "编辑" entry): leave the editor after
        // saving and go back to the read-only view.
        setEditing(false);
        setDraft(null);
        baselineRef.current = null;
      } else {
        // Edit-mode session: stay in the editor after saving — the textarea
        // is not unmounted and its value is not rewritten, so the native
        // undo stack survives. Only the dirty flag is cleared, so switching
        // files or toggling read-only won't false-alarm.
        baselineRef.current = draft;
      }
      setDirty(false);
      // Parent refreshes git status (file becomes modified → badge) and
      // bumps the reload key so content + diff view refetch the new bytes.
      onSaved?.();
      toast?.(t("source.savedPath", { filePath }));
    } catch (e) {
      setSaveErr(e.message);
      toast?.(t("common.saveFailedColon", { message: e.message }), "err");
    } finally {
      setSaving(false);
    }
  }

  // Toggle between content / diff. While editing, the diff view is a live
  // preview of the in-editor draft (HEAD vs draft) — no save is needed just
  // to inspect changes; saving is only triggered by the explicit Save button.
  function handleToggleMode() {
    const next = mode === "content" ? "diff" : "content";
    setMode(next);
    // Only the read-only mode records the choice; in edit mode the diff is
    // a transient peek and the source view stays the default.
    if (!editMode) onModeChange?.(next);
  }

  // CodeMirror owns scrolling inside SourceEditor; no manual sync needed.

  // DiffView reports its summary here; `null` clears the toolbar slot.
  const handleDiffSummary = useCallback((s) => setDiffSummary(s), []);

  // Auto-enter the editor when (a) a file was just switched while in edit
  // mode — once its content has loaded — or (b) the mode was just toggled
  // ON with a file already open. Both are one-shot: after Save/Cancel the
  // user stays on the current view and only file switches / re-toggling
  // enter editing again.
  // Switching back to read-only also takes effect immediately: a clean
  // draft exits the editor, an unsaved one asks first (declining keeps the
  // editor open and restores the button's "Edit mode" state, so the toggle
  // never appears stuck).
  useEffect(() => {
    const rising = !prevEditModeRef.current && editMode;
    const falling = prevEditModeRef.current && !editMode;
    prevEditModeRef.current = editMode;
    if (rising && mode === "diff") {
      // Turning edit mode ON snaps back to the source view — editing
      // happens on source, diffs are for reviewing. Not reported upward so
      // the parked preference keeps recording read-only choices only.
      setMode("content");
    }
    if (!editMode) {
      setPendingAutoEdit(false);
      // Coming back to read-only: a changed file returns to the diff view
      // (reviewers read diffs), matching the file-switch default.
      if (falling && hasChanges && mode !== "diff") {
        setMode("diff");
        onModeChange?.("diff");
      }
      if (falling && editing && !confirm) {
        if (dirty) {
          setConfirm({
            title: t("source.discardChangesQ"),
            message: t("source.unsavedSwitchDiscard"),
            confirmLabel: t("common.discard"),
            danger: true,
            onConfirm: () => {
              setEditing(false);
              setDraft(null);
              setDirty(false);
              setSaveErr("");
            },
            onCancel: () => {
              // Keep the draft and continue editing, restoring the mode
              // button to "Edit mode" so the toggle stays in sync.
              onEditModeToggle?.(true);
            },
          });
        } else {
          setEditing(false);
          setDraft(null);
          setSaveErr("");
        }
      }
      return;
    }
    if (view && !editing && (pendingAutoEdit || rising)) {
      setPendingAutoEdit(false);
      startEdit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoEdit, view, editing, editMode, confirm, mode, hasChanges]);

  // App-wide confirm dialog (same markup as everywhere else in the app).
  // Defined here so it can render above both the empty state and the
  // viewer — otherwise a pending file switch would be left unanswered.
  const confirmDialog = confirm && (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          confirm.onCancel?.();
          setConfirm(null);
        }
      }}
    >
      <div className="modal confirm" role="dialog" aria-modal="true">
        <div className="modal-header">
          <strong>{confirm.title}</strong>
          <button
            className="icon-btn"
            onClick={() => {
              confirm.onCancel?.();
              setConfirm(null);
            }}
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
        <div className="modal-body">{confirm.message}</div>
        <div className="modal-footer">
          <button
            onClick={() => {
              confirm.onCancel?.();
              setConfirm(null);
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            className={confirm.danger ? "danger" : "primary"}
            onClick={() => {
              confirm.onConfirm?.();
              setConfirm(null);
            }}
          >
            {confirm.confirmLabel || t("common.confirm")}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {!filePath ? (
        <div className="empty" style={{ padding: 40 }}>
          {t("source.selectFileLeft")}
        </div>
      ) : (
        <div className="src-viewer">
      <div className="src-viewer-toolbar">
        <span className="src-viewer-path" title={filePath}>
          {filePath}
        </span>
        {hasChanges && (
          <button
            className="tiny"
            onClick={handleToggleMode}
            title={
              mode === "content" ? t("diff.viewChanges") : t("diff.viewSource")
            }
          >
            {mode === "content" ? t("diff.changes") : t("nav.source")}
          </button>
        )}
        {mode === "content" && !editing && (
          <span className="src-viewer-meta">
            {data
              ? t("diff.totalLines", { total: data.totalLines }) +
                (lang ? ` · ${lang}` : "") +
                (data.mtime != null
                  ? ` · ${formatDateTime(data.mtime)}`
                  : "")
              : ""}
          </span>
        )}
        {mode === "diff" && diffSummary && (
          <span className="src-viewer-meta src-toolbar-diff">
            <span className="src-diff-count add">+{diffSummary.add}</span>
            <span className="src-diff-count del">−{diffSummary.del}</span>
            <span className="src-diff-status">
              {t("source.statusRelativeHeadVar", {
                // Clean ("C") files carry a human-readable label; other
                // statuses keep the raw git letter as before.
                status:
                  diffSummary.status === "C"
                    ? t("git.status.clean")
                    : diffSummary.status,
              })}
              {diffSummary.mtime != null &&
                ` · ${formatDateTime(diffSummary.mtime)}`}
            </span>
          </span>
        )}
        {editing && (
          <span
            className={`src-edit-status${dirty ? " dirty" : ""}`}
            title={dirty ? t("source.hasUnsavedChanges") : t("source.editing")}
          >
            {dirty ? t("source.unsavedDot") : t("source.cleanDot")}
          </span>
        )}
        {!editing && (
          <button
            className="tiny"
            style={{ marginLeft: "auto" }}
            onClick={startEdit}
            disabled={!view}
            title={view ? t("source.editFile") : t("common.loading")}
          >
            {t("common.edit")}
          </button>
        )}
        {editing && (
          <>
            <button
              className="tiny primary"
              style={{ marginLeft: "auto" }}
              onClick={handleSave}
              disabled={saving || !dirty}
              title={dirty ? t("source.saveChanges") : t("source.noUnsavedChanges")}
            >
              {saving ? t("common.saving") : t("common.save")}
            </button>
            <button
              className="tiny"
              onClick={cancelEdit}
              disabled={saving}
              title={t("source.discardAndExit")}
            >
              {t("common.cancel")}
            </button>
          </>
        )}
        <label className="src-viewer-wrap">
          <input
            type="checkbox"
            checked={wrap}
            title={t("source.wordWrap")}
            onChange={(e) => {
              const next = e.target.checked;
              setWrap(next);
              onWrapChange?.(next);
            }}
          />
          {t("source.wordWrap")}
        </label>
      </div>
      {saveErr && (
        <div className="src-viewer-msg src-viewer-err src-save-err">
          {t("common.saveFailedColon", { message: saveErr })}
        </div>
      )}
      <div className="src-viewer-body">
        {editing ? (
          <>
            {/* CodeMirror is mounted once per edit session and stays mounted
                while previewing the diff (display:none hides it without
                unmounting), so the native undo/redo stack survives view
                switches. The parent tracks the text via onChange and never
                re-seeds the document. */}
            <div
              className="src-editor"
              style={{ display: mode === "diff" ? "none" : undefined }}
            >
              <SourceEditor
                initialContent={draft ?? ""}
                lang={lang}
                wrap={wrap}
                baseline={gitBaseline}
                onSave={handleSave}
                onSendToAgent={onSendToAgent}
                onChange={(doc) => {
                  setDraft(doc);
                  // Derived dirty: equal to the last-saved baseline means
                  // nothing is unsaved, even after undoing all edits back
                  // to the original content (VS Code semantics).
                  setDirty(doc !== baselineRef.current);
                }}
              />
            </div>
            {/* DiffView stays mounted while editing (hidden when showing the
                editor) so switching views never re-fetches git. */}
            <div
              style={{ display: mode === "diff" ? undefined : "none" }}
            >
              <DiffView
                project={project}
                filePath={filePath}
                wrap={wrap}
                reloadKey={reloadKey}
                draftContent={dirty ? draft : null}
                onSummary={handleDiffSummary}
                gitIsRepo={gitIsRepo}
                // Clean files omit both sides from git-diff; the worktree
                // lines are the HEAD baseline, so hand them over so the
                // diff preview still has an old side to compare the draft
                // against.
                fallbackContent={view ? view.lines.join("\n") : undefined}
              />
            </div>
          </>
        ) : mode === "diff" ? (
          <DiffView
            project={project}
            filePath={filePath}
            wrap={wrap}
            reloadKey={reloadKey}
            onSummary={handleDiffSummary}
            gitIsRepo={gitIsRepo}
          />
        ) : (
          <>
            {loading && !view && (
              <div className="src-viewer-msg">{t("common.loading")}</div>
            )}
            {err && (
              <div className="src-viewer-msg src-viewer-err">
                {t("common.readFailed", { err })}
              </div>
            )}
            {/* Read-only CodeMirror instance: same renderer/theme as the
                  editor, so view/edit colors are identical. Keyed on the
                  file + reload counter, so a file switch or post-save refresh
                  remounts it with fresh content (CM seeding happens on mount). */}
              {view && (
                <SourceEditor
                  key={`${filePath}:${reloadKey}`}
                  initialContent={view.lines.join("\n")}
                  lang={lang}
                  readOnly
                  wrap={wrap}
                  baseline={gitBaseline}
                  onSendToAgent={onSendToAgent}
                />
              )}
          </>
        )}
      </div>
        </div>
      )}
      {confirmDialog}
    </>
  );
}



export default function SourceBrowser({ project, projectPath, toast, onSendToAgent }) {
  const { t } = useI18n();
  const [rootEntries, setRootEntries] = useState(null);
  const [rootErr, setRootErr] = useState("");
  const [rootLoading, setRootLoading] = useState(false);

  // Viewer mode across the whole page. Read-only (default): clicking a
  // file opens the usual Content/Diff view, editing only after the Edit
  // button. Edit mode: clicking a file opens the editor directly.
  // Persisted per project in localStorage (with the selection state below)
  // so the mode survives page refresh without flashing.
  const [editMode, setEditMode] = useState(() => {
    if (!project) return false;
    try {
      const stored = localStorage.getItem(`sourceBrowser_${project}`);
      return stored ? !!JSON.parse(stored).editMode : false;
    } catch {
      return false;
    }
  });

  // Last reliable content/diff choice for the current file, parked in the
  // same `sourceBrowser_<project>` object as the rest of the viewer state
  // (one value per project — the viewer shows a single file at a time).
  // Seeded synchronously so a tab switch or refresh restores the view
  // without waiting for any async state. Only *reliable* decisions are
  // reported up through FileViewer's onModeChange; transient "content"
  // while git status loads is never parked.
  const [viewMode, setViewMode] = useState(() => {
    if (!project) return "";
    try {
      const stored = localStorage.getItem(`sourceBrowser_${project}`);
      const m = stored ? JSON.parse(stored).mode : "";
      return m === "content" || m === "diff" ? m : "";
    } catch {
      return "";
    }
  });

  // Auto-wrap preference for the file viewer, parked in the same
  // `sourceBrowser_<project>` object. `false` is stored explicitly so an
  // unchecked box restores as unchecked; anything else defaults to true.
  const [wrapPref, setWrapPref] = useState(() => {
    if (!project) return true;
    try {
      const stored = localStorage.getItem(`sourceBrowser_${project}`);
      return stored ? JSON.parse(stored).wrap !== false : true;
    } catch {
      return true;
    }
  });

  // Git status snapshot; refreshed on demand and when the project changes.
  const [git, setGit] = useState(null);
  const [gitLoading, setGitLoading] = useState(false);

  // One-time cleanup: the view-mode preference used to be stored per file
  // (srcMode_<project>::<path>); it now lives inside the project object as a
  // single `mode` value. Drop any leftover per-file keys.
  useEffect(() => {
    const drop = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("srcMode_")) drop.push(k);
    }
    drop.forEach((k) => localStorage.removeItem(k));
  }, []);

  // Persist selection + expanded set across tab switches for the same
  // project. Keying by project name so unrelated projects don't leak state.
  // Also persist to localStorage so state survives page refresh (F5).
  const [selected, setSelected] = useState("");
  const [expandedSet, setExpandedSet] = useState(() => new Set());

  // Right-click context menu on the directory tree. {x, y, path, name, type}
  // — closes on outside mousedown / Escape, exactly like the editor's menu.
  const [ctxMenu, setCtxMenu] = useState(null);
  const ctxMenuRef = useRef(null);

  // Inline create / rename editing inside the tree: null or one of
  //   { kind: "rename", path }          rename the entry at `path`
  //   { kind: "create-file", dirPath }  new file inside `dirPath` ("" = root)
  //   { kind: "create-dir", dirPath }   new dir inside `dirPath`
  const [editing, setEditing] = useState(null);

  // Confirm dialog (destructive delete), same app-wide modal as FileViewer.
  const [confirm, setConfirm] = useState(null);

  // Directory tree pane width. The .src-browser grid reads it from the
  // --tree-width CSS var; while dragging we update the var directly on the
  // DOM (no re-render per mousemove) and commit the final value on release.
  const [treeWidth, setTreeWidth] = useState(() => {
    const w = parseFloat(
      (typeof window !== "undefined" ? localStorage.getItem("srcTreeWidth") : null) || ""
    );
    return Number.isFinite(w) && w >= 180 && w <= 720 ? w : 320;
  });
  const browserRef = useRef(null);
  const resizeDragRef = useRef(null); // { startX, startW } while dragging
  const onResizeStart = (e) => {
    e.preventDefault();
    resizeDragRef.current = { startX: e.clientX, startW: treeWidth };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e) => {
    if (!resizeDragRef.current) return;
    const { startX, startW } = resizeDragRef.current;
    const w = Math.min(720, Math.max(180, startW + e.clientX - startX));
    browserRef.current.style.setProperty("--tree-width", `${w}px`);
  };
  const onResizeEnd = (e) => {
    if (!resizeDragRef.current) return;
    resizeDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    const w = parseFloat(
      browserRef.current.style.getPropertyValue("--tree-width").replace("px", "")
    );
    if (Number.isFinite(w)) {
      setTreeWidth(w);
      writeAppState((s) => ({ ...s, srcTreeWidth: w }));
    }
  };

  useEffect(() => {
    if (!project) return;
    try {
      const stored = localStorage.getItem(`sourceBrowser_${project}`);
      if (stored) {
        const parsed = JSON.parse(stored);
        setSelected(parsed.selected || "");
        setExpandedSet(new Set(parsed.expandedSet || []));
        setEditMode(!!parsed.editMode);
      }
    } catch {
    }
  }, [project]);

  const toggleExpanded = useCallback((path) => {
    setExpandedSet((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const saveState = useCallback(() => {
    if (!project) return;
    try {
      localStorage.setItem(
        `sourceBrowser_${project}`,
        JSON.stringify({
          selected,
          expandedSet: Array.from(expandedSet),
          editMode,
          mode: viewMode,
          wrap: wrapPref,
        })
      );
    } catch {
    }
  }, [project, selected, expandedSet, editMode, viewMode, wrapPref]);

  useEffect(() => {
    saveState();
  }, [saveState]);

  const loadRoot = useCallback(async () => {
    if (!project) return;
    setRootLoading(true);
    setRootErr("");
    try {
      const d = await api.getTree(project, "");
      setRootEntries(d.entries || []);
    } catch (e) {
      setRootErr(e.message);
      setRootEntries(null);
    } finally {
      setRootLoading(false);
    }
  }, [project]);

  const loadGit = useCallback(async () => {
    if (!project) return;
    setGitLoading(true);
    try {
      const d = await api.getGitStatus(project);
      setGit(d);
    } catch {
      setGit(null);
    } finally {
      setGitLoading(false);
    }
  }, [project]);

  // Bumped by the single "refresh all" toolbar button. FileViewer watches
  // this via its `reloadKey` prop and re-fetches both the content and the
  // diff view. Directory tree children re-fetch is handled by unmounting
  // the tree entirely when this changes (see the treeReloadKey below).
  const [fileReloadKey, setFileReloadKey] = useState(0);

  // After a file is saved in the editor: refetch its content (and the diff
  // view) and refresh git status so the tree badge flips to "modified".
  const handleSaved = useCallback(async () => {
    setFileReloadKey((k) => k + 1);
    await loadGit();
  }, [loadGit]);

  // Selecting a file (from the tree or a viewer-level switch) must invalidate
  // the versioned git-diff cache for it: that cache only self-invalidates on
  // reloadKey bumps (save/refresh), but external writers (e.g. a pipeline
  // stage editing the repo) change the worktree at any time, so a re-open must
  // always refetch. Re-clicking the file that is already open would otherwise
  // be a no-op (setState with the same value bails out) — bump the reload key
  // instead so the viewer re-reads the current bytes from disk.
  const selectFile = useCallback(
    (path) => {
      if (!path) return;
      api.gitDiffInvalidate(project, path);
      if (path === selected) {
        setFileReloadKey((k) => k + 1);
        return;
      }
      setSelected(path);
    },
    [project, selected]
  );

  const resetState = useCallback(() => {
    if (!project) return;
    setSelected("");
    setExpandedSet(new Set());
    try {
      localStorage.removeItem(`sourceBrowser_${project}`);
    } catch {
    }
  }, [project]);

  const expandAll = useCallback(async () => {
    if (!project || !rootEntries) return;
    setRootLoading(true);
    try {
      const allPaths = await collectAllDirPaths(project, rootEntries);
      setExpandedSet(allPaths);
    } catch (e) {
      // ignore
    } finally {
      setRootLoading(false);
    }
  }, [project, rootEntries]);

  const refreshAll = useCallback(async () => {
    if (!project) return;
    // Fire both directory + git status reloads in parallel, and bump the
    // file reload key so the currently open file also refetches. We also
    // reset any per-node "already loaded children" caches by remounting
    // the tree — that's what treeReloadKey drives via React's key prop.
    setFileReloadKey((k) => k + 1);
    setTreeReloadKey((k) => k + 1);
    await Promise.all([loadRoot(), loadGit()]);
  }, [project, loadRoot, loadGit]);

  // Changing this key remounts every TreeNode, which flushes the per-node
  // lazy-loaded children cache. Without this, if a subdirectory was
  // already expanded, "refresh" wouldn't pick up files added/removed
  // inside it — it would just re-fetch the ROOT listing.
  const [treeReloadKey, setTreeReloadKey] = useState(0);

  // ---- Tree context-menu + create/rename/delete handlers ------------------
  const closeCtx = useCallback(() => setCtxMenu(null), []);
  const cancelEdit = useCallback(() => setEditing(null), []);

  // Close the context menu on outside mousedown or Escape (same dismissal
  // as the editor's context menu, so the two behave identically).
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target))
        closeCtx();
    };
    const onKey = (e) => {
      if (e.key === "Escape") closeCtx();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctxMenu]);

  // Open the menu at the pointer; coordinates are clamped like the editor's
  // menu so it never overflows the viewport. `root` marks a right-click on
  // the tree's blank space, offering root-level create actions and a
  // whole-project download.
  function handleCtxMenu(e, entry, fullPath, root = false) {
    e.preventDefault();
    setCtxMenu({
      x: Math.min(e.clientX, window.innerWidth - 200),
      y: Math.min(e.clientY, window.innerHeight - 300),
      path: fullPath,
      name: entry?.name ?? "",
      type: entry?.type ?? "dir",
      root,
    });
  }

  // 新建文件 / 新建目录: drop the context menu and start an inline input at
  // the top of the target directory's child list. The target is the
  // right-clicked directory, or — when a file was right-clicked — the folder
  // that holds it. The directory is force-expanded so the input is always
  // visible, even when it was closed.
  function startCreate(kind) {
    if (!ctxMenu) return;
    let dirPath = ctxMenu.path;
    if (ctxMenu.type === "file") {
      const slash = dirPath.lastIndexOf("/");
      dirPath = slash >= 0 ? dirPath.slice(0, slash) : "";
    }
    setCtxMenu(null);
    if (dirPath) {
      setExpandedSet((prev) => {
        if (prev.has(dirPath)) return prev;
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
    }
    setEditing(
      kind === "dir"
        ? { kind: "create-dir", dirPath }
        : { kind: "create-file", dirPath }
    );
  }

  function startRename() {
    if (!ctxMenu) return;
    setEditing({ kind: "rename", path: ctxMenu.path });
    setCtxMenu(null);
  }

  // Commit the inline input: rename the entry under edit, or create the new
  // file/directory inside the target folder. The whole tree is refreshed
  // afterwards (which also remounts the input), so the new layout appears
  // immediately. On failure the input stays open so the user can retry.
  async function submitEdit(name) {
    if (!editing) return;
    if (editing.kind === "rename") {
      const from = editing.path;
      const slash = from.lastIndexOf("/");
      const dir = slash >= 0 ? from.slice(0, slash) : "";
      const to = dir ? `${dir}/${name}` : name;
      try {
        await api.fsRename(project, from, to);
        setEditing(null);
        await refreshAll();
        // Follow the selection onto the renamed entry (also when a renamed
        // directory held the selected file).
        if (selected === from) setSelected(to);
        else if (selected.startsWith(from + "/")) {
          setSelected(to + selected.slice(from.length));
        }
        toast?.(t("source.renamedFromTo", { from, to }));
      } catch (e) {
        toast?.(t("source.renameFailed", { message: e.message }), "err");
      }
      return;
    }
    // create-file / create-dir
    const type = editing.kind === "create-dir" ? "dir" : "file";
    const dirPath = editing.dirPath;
    const childPath = dirPath ? `${dirPath}/${name}` : name;
    try {
      await api.fsCreate(project, childPath, type, "");
      setEditing(null);
      await refreshAll();
      if (type === "file") setSelected(childPath);
      toast?.(t("source.createdPath", { childPath }));
    } catch (e) {
      toast?.(t("source.createFailed", { message: e.message }), "err");
    }
  }

  // 删除: ask for confirmation first (destructive + recursive for dirs),
  // then delete and refresh. A selected file that lived under the deleted
  // path is deselected since it no longer exists.
  function startDelete() {
    if (!ctxMenu) return;
    const { path, name, type } = ctxMenu;
    setCtxMenu(null);
    setConfirm({
      title: type === "dir" ? t("source.deleteDirQ") : t("source.deleteFileQ"),
      message:
        type === "dir"
          ? t("source.deleteDirConfirm", {
              name: <strong>{name}</strong>,
            })
          : t("source.deleteFileConfirm", {
              name: <strong>{name}</strong>,
            }),
      confirmLabel: t("common.delete"),
      danger: true,
      onConfirm: async () => {
        try {
          await api.fsDelete(project, path);
          if (selected === path || selected.startsWith(path + "/")) {
            setSelected("");
          }
          await refreshAll();
          toast?.(t("source.deletedPath", { path }));
        } catch (e) {
          toast?.(t("source.deleteFailed", { message: e.message }), "err");
        }
      },
    });
  }

  // 复制路径 / 复制相对路径: copy the file's absolute on-disk path, or its
  // project-relative path, onto the clipboard. Both refer to the same
  // right-clicked node.
  function handleCopyPath(which) {
    if (!ctxMenu) return;
    const rel = ctxMenu.path;
    const text =
      which === "abs"
        ? rel
          ? projectPath
            ? `${projectPath}/${rel}`
            : rel
          : projectPath || ""
        : rel;
    setCtxMenu(null);
    const suffix = which === "abs" ? "" : "相对";
    const ok = () =>
      toast?.(t("source.copiedPath", { suffix, text }));
    const fail = (e) => toast?.(t("source.copyFailed", { message: e.message }), "err");
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(ok, fail);
    } else {
      // Fallback for non-secure contexts: hidden textarea + execCommand.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        ok();
      } catch (e) {
        fail(e);
      } finally {
        ta.remove();
      }
    }
  }

  // 下载: fetch the node's exact bytes from the backend. Files are streamed
  // raw; folders are zipped by the server and saved as <name>.zip. On the
  // tree's blank-space menu (path empty) this downloads the whole project.
  async function handleDownload() {
    if (!ctxMenu || (ctxMenu.type !== "file" && ctxMenu.type !== "dir"))
      return;
    const { path, name, type } = ctxMenu;
    setCtxMenu(null);
    try {
      const resp = await authFetch(api.downloadUrl(project, path));
      if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try {
          const err = await resp.json();
          if (err?.error) detail = err.error;
        } catch {
          /* non-json error body */
        }
        throw new Error(detail);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const base = name || project;
      a.download = type === "dir" ? `${base}.zip` : base;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      toast?.(t("source.downloadedPath", { path }));
    } catch (e) {
      toast?.(t("source.downloadFailed", { message: e.message }), "err");
    }
  }

  // Reset local state whenever the project changes, then reload.
  // State is restored from localStorage by the separate useEffect above.
  useEffect(() => {
    setRootEntries(null);
    setGit(null);
    if (project) {
      loadRoot();
      loadGit();
    } else {
      setSelected("");
      setExpandedSet(new Set());
    }
  }, [project, loadRoot, loadGit]);

  const dirStatus = useMemo(
    () => (git?.files ? buildDirStatus(git.files) : {}),
    [git]
  );
  const fileStatus = git?.files || {};

  if (!project)
    return <div className="empty">{t('nav.selectOrImportProjectFirst')}</div>;

  return (
    <div
      className="src-browser"
      ref={browserRef}
      style={{ "--tree-width": `${treeWidth}px` }}
    >
      <div className="src-browser-left">
        <div className="src-browser-header">
          <div className="src-browser-title">
            <strong
              title={projectPath || project}
            >
              {project}
            </strong>
            <button
              className={`src-browser-editable${editMode ? " on" : ""}`}
              title={
                editMode
                  ? t("source.editModeHint")
                  : t("source.reviewModeHint")
              }
              onClick={() => setEditMode((m) => !m)}
            >
              {editMode ? t("source.editMode") : t("source.reviewMode")}
            </button>
          </div>
          <div className="src-browser-actions">
            <button
              className="icon-btn"
              onClick={expandedSet.size > 0 ? resetState : expandAll}
              disabled={rootLoading || gitLoading}
              title={
                expandedSet.size > 0
                  ? t("source.collapseAllDirs")
                  : t("source.expandAllDirs")
              }
              aria-label={
                expandedSet.size > 0 ? t("source.collapseAllDirs") : t("source.expandAllDirs")
              }
            >
              {expandedSet.size > 0 ? (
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
                  <path d="M2 10l6-6 6 6" />
                </svg>
              ) : (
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
                  <path d="M2 6l6 6 6-6" />
                </svg>
              )}
            </button>
            <button
              className="icon-btn"
              onClick={refreshAll}
              disabled={rootLoading || gitLoading}
              title={t("source.refreshHint")}
              aria-label={t("common.refresh")}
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
          </div>
        </div>
        {git && git.isRepo && (
          <div className="src-git-summary" title={t("source.readOnly")}>
            <span
              className="src-git-branch"
              title={t("source.currentBranch", { branch: git.branch })}
            >
              ⎇ {git.branch || t("source.unknownBranch")}
            </span>
            {(git.ahead > 0 || git.behind > 0) && (
              <span className="src-git-track">
                {git.ahead > 0 ? `↑${git.ahead}` : ""}
                {git.behind > 0 ? ` ↓${git.behind}` : ""}
              </span>
            )}
          </div>
        )}
        {git && !git.isRepo && (
          <div className="src-git-summary muted">{t("source.noGitRepo")}</div>
        )}
        <div
          className="src-tree"
          onContextMenu={(e) => {
            // Right-clicking blank space inside the tree also opens the menu
            // (新建文件 / 新建目录 at the project root). Row right-clicks
            // already stopPropagation so they never reach here.
            e.preventDefault();
            handleCtxMenu(e, null, "", true);
          }}
        >
          {rootLoading && !rootEntries && (
            <div className="tree-msg">{t("common.loading")}</div>
          )}
          {rootErr && <div className="tree-msg tree-err">{rootErr}</div>}
          {rootEntries &&
            editing &&
            editing.dirPath === "" && (
              <div className="tree-row tree-row-input" style={{ paddingLeft: 8 }}>
                <TreeNameInput
                  placeholder={
                    editing.kind === "create-dir" ? t("source.directoryName") : t("source.fileName")
                  }
                  onCommit={submitEdit}
                  onCancel={cancelEdit}
                />
              </div>
            )}
          {rootEntries &&
            rootEntries.map((entry) => (
              <TreeNode
                key={`${treeReloadKey}/${entry.name}`}
                project={project}
                parentPath=""
                entry={entry}
                depth={0}
                selected={selected}
                onSelect={selectFile}
                fileStatus={fileStatus}
                dirStatus={dirStatus}
                expandedSet={expandedSet}
                toggleExpanded={toggleExpanded}
                onCtxMenu={handleCtxMenu}
                editing={editing}
                onSubmitEdit={submitEdit}
                onCancelEdit={cancelEdit}
              />
            ))}
        </div>
      </div>
      <div
        className="src-tree-resizer"
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
      />
      <div className="src-browser-right">
        <FileViewer
          project={project}
          filePath={selected}
          hasChanges={!!(selected && fileStatus[selected])}
          gitIsRepo={git ? git.isRepo : undefined}
          reloadKey={fileReloadKey}
          onSaved={handleSaved}
          onSelect={selectFile}
          toast={toast}
          editMode={editMode}
          onEditModeToggle={setEditMode}
          initialMode={viewMode}
          onModeChange={setViewMode}
          wrapPref={wrapPref}
          onWrapChange={setWrapPref}
          onSendToAgent={onSendToAgent}
        />
      </div>
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {ctxMenu.root ? (
            // Blank-space right-click: root-level create actions + a
            // whole-project download.
            <>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => startCreate("file")}
              >
                <span className="ctx-menu-label">{t("source.newFile")}</span>
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => startCreate("dir")}
              >
                <span className="ctx-menu-label">{t("source.newDirectory")}</span>
              </button>
              <div className="ctx-menu-divider" />
              <button
                type="button"
                className="ctx-menu-item"
                onClick={handleDownload}
              >
                <span className="ctx-menu-label">{t("common.download")}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => startCreate("file")}
              >
                <span className="ctx-menu-label">{t("source.newFile")}</span>
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => startCreate("dir")}
              >
                <span className="ctx-menu-label">{t("source.newDirectory")}</span>
              </button>
              <div className="ctx-menu-divider" />
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => handleCopyPath("abs")}
              >
                <span className="ctx-menu-label">{t("source.copyPath")}</span>
              </button>
              <button
                type="button"
                className="ctx-menu-item"
                onClick={() => handleCopyPath("rel")}
              >
                <span className="ctx-menu-label">{t("source.copyRelativePath")}</span>
              </button>
              {ctxMenu.type === "file" || ctxMenu.type === "dir" ? (
                <button
                  type="button"
                  className="ctx-menu-item"
                  onClick={handleDownload}
                >
                  <span className="ctx-menu-label">{t("common.download")}</span>
                </button>
              ) : null}
              <div className="ctx-menu-divider" />
              <button
                type="button"
                className="ctx-menu-item"
                onClick={startRename}
              >
                <span className="ctx-menu-label">{t("source.rename")}</span>
              </button>
              <button
                type="button"
                className="ctx-menu-item danger"
                onClick={startDelete}
              >
                <span className="ctx-menu-label">{t("common.delete")}</span>
              </button>
            </>
          )}
        </div>
      )}
      {confirm && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              confirm.onCancel?.();
              setConfirm(null);
            }
          }}
        >
          <div className="modal confirm" role="dialog" aria-modal="true">
            <div className="modal-header">
              <strong>{confirm.title}</strong>
              <button
                className="icon-btn"
                onClick={() => {
                  confirm.onCancel?.();
                  setConfirm(null);
                }}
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
            <div className="modal-body">{confirm.message}</div>
            <div className="modal-footer">
              <button
                onClick={() => {
                  confirm.onCancel?.();
                  setConfirm(null);
                }}
              >
                {t("common.cancel")}
              </button>
              <button
                className={confirm.danger ? "danger" : "primary"}
                onClick={() => {
                  confirm.onConfirm?.();
                  setConfirm(null);
                }}
              >
                {confirm.confirmLabel || t("common.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
