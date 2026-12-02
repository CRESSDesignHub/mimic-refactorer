import React, { useEffect, useRef, useState } from "react";
// CodeMirror 6 modules for the inline editor / read-only source view. The
// `cm`-prefixed aliases avoid a name clash with the highlight.js language
// modules imported by SourceBrowser.jsx (go/javascript/python/java/xml/json/
// yaml), which still power the diff-view line highlighter over there.
import { EditorState, StateEffect, StateField, RangeSetBuilder } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, gutter, GutterMarker } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment, insertBlankLine, undo, redo, undoDepth, redoDepth, selectAll } from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel } from "@codemirror/search";
import { StreamLanguage, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { oneDark } from "@codemirror/theme-one-dark";
import { javascript as cmJavascript } from "@codemirror/lang-javascript";
import { python as cmPython } from "@codemirror/lang-python";
import { go as cmGo } from "@codemirror/lang-go";
import { java as cmJava } from "@codemirror/lang-java";
import { xml as cmXml } from "@codemirror/lang-xml";
import { json as cmJson } from "@codemirror/lang-json";
import { cpp as cmCpp } from "@codemirror/lang-cpp";
import { css as cmCss } from "@codemirror/lang-css";
import { html as cmHtml } from "@codemirror/lang-html";
import { markdown as cmMarkdown } from "@codemirror/lang-markdown";
import { php as cmPhp } from "@codemirror/lang-php";
import { rust as cmRust } from "@codemirror/lang-rust";
import { sql as cmSql } from "@codemirror/lang-sql";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { yaml as cmYaml } from "@codemirror/legacy-modes/mode/yaml";
import { properties as cmProperties } from "@codemirror/legacy-modes/mode/properties";
import { toml as cmToml } from "@codemirror/legacy-modes/mode/toml";
import { dockerFile as cmDockerfile } from "@codemirror/legacy-modes/mode/dockerfile";
import { ruby as cmRuby } from "@codemirror/legacy-modes/mode/ruby";
import { lua as cmLua } from "@codemirror/legacy-modes/mode/lua";
import { diffLines } from "diff";
import { useI18n } from "./i18n";

// ============================================================================
// Inline CodeMirror source view / editor. Renders BOTH the read-only file
// view and the in-place editor, so the two always share the exact same
// highlighter and theme — no color mismatch between viewing and editing. In
// edit mode the editor is deliberately NOT controlled: `initialContent` is
// used only when the component mounts (once per edit session; the parent
// unmounts us on cancel/save-exit), so the native undo/redo stack
// (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y) is preserved. The parent
// receives the text via `onChange` to keep its draft / dirty state in sync
// for save + diff preview. In read-only mode no keyboard mappings, history
// or change listener are installed.
//
// Appearance follows the app-wide theme (the resolved `data-theme` attribute
// on <html>, which also honors "auto" + system preference). Light mode uses
// the GitHub Light palette on a white editor; dark mode uses the One Dark
// theme. A theme flip reconfigures the editor in place
// (StateEffect.reconfigure), so the document and undo stack survive.

// Map the language names produced by detectLang() in SourceBrowser.jsx (the
// values of EXT_LANG, our single source of truth) to a CodeMirror syntax
// extension; unknown languages stay plain text.
const LANG_EXT = {
  javascript: [cmJavascript({ jsx: true })],
  typescript: [cmJavascript({ typescript: true, jsx: true })],
  python: [cmPython()],
  go: [cmGo()],
  java: [cmJava()],
  cpp: [cmCpp()],
  html: [cmHtml()],
  css: [cmCss()],
  xml: [cmXml()],
  json: [cmJson()],
  bash: [StreamLanguage.define(shell)],
  yaml: [StreamLanguage.define(cmYaml)],
  sql: [cmSql()],
  markdown: [cmMarkdown()],
  php: [cmPhp()],
  rust: [cmRust()],
  properties: [StreamLanguage.define(cmProperties)],
  toml: [StreamLanguage.define(cmToml)],
  dockerfile: [StreamLanguage.define(cmDockerfile)],
  ruby: [StreamLanguage.define(cmRuby)],
  lua: [StreamLanguage.define(cmLua)],
};

// ============================================================================
// Git change gutter. Both the read-only view and the live edit session paint
// a thin per-line change block left of the line numbers: green = added,
// amber = modified, red = deleted. Both views diff the SAME baseline — the
// git HEAD content of the file (fetched once per file) — against the current
// bytes, so the editor shows every change relative to HEAD, including the
// ones already present when editing started, and the marks update on every
// keystroke. Clicking a block opens a popup with the removed/added lines and
// their before/after line numbers, VS Code style. Non-git / untracked and
// too-large / binary files keep a marker-free gutter (baseline stays null).

// One gutter marker: a thin color block (green = added, amber = modified,
// red = deleted). `removed`/`added` hold the change detail fed to the click
// popup. The gutter stays visually quiet and works in both themes.
class GitGutterMarker extends GutterMarker {
  constructor(info) {
    super();
    this.kind = info.kind;
    this.removed = info.removed || [];
    this.added = info.added || [];
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-gitMark cm-git-${this.kind}`;
    return el;
  }
  eq(other) {
    // Marks for a given (baseline, doc) are deterministic, so comparing the
    // block sizes keeps the gutter DOM stable across recomputes.
    return (
      this.kind === other.kind &&
      this.removed.length === other.removed.length &&
      this.added.length === other.added.length
    );
  }
}

// Re-derives the marks whenever the document changes (live in edit mode).
// create()/update() diff `baseline` against the current doc and build a
// RangeSet by mapping 1-based line numbers onto document offsets. provide()
// mounts a gutter right of the line numbers and wires the click popup.
function gitGutterField(baseline, t) {
  return StateField.define({
    create(state) {
      return buildGitMarks(state, baseline);
    },
    update(prev, tr) {
      // Theme/wrap reconfigures reuse the value (doc lines didn't move);
      // real doc edits re-derive so the marks follow the keystrokes.
      if (!tr.docChanged) return prev;
      return buildGitMarks(tr.state, baseline);
    },
    provide: (f) =>
      gutter({
        class: "cm-git-gutter",
        markers: (v) => v.state.field(f),
        domEventHandlers: {
          click: (view, line, event) => {
            if (!line) return false;
            let marker = null;
            view.state
              .field(f)
              .between(line.from, line.from, (_a, _b, m) => {
                marker = m;
                return false;
              });
            if (marker) showGitPopup(view, line.from, marker, event, t);
            else hideGitPopup();
            return true;
          },
        },
      }),
  });
}

// Compute the marks for a (state, baseline) pair and pack them into a
// RangeSet. Each change becomes one hunk whose block is spread over every
// current line it covers — all those gutter blocks share the hunk's data, so
// clicking any of them opens the popup for the WHOLE consecutive change, like
// VS Code's single hover target on a diff hunk.
function buildGitMarks(state, baseline) {
  const builder = new RangeSetBuilder();
  const hunks = computeGitMarks(baseline, state.doc.toString());
  for (const hunk of hunks) {
    if (hunk.kind === "del") {
      // A deletion owns no current line; paint its mark on the first
      // surviving line after the hole (or the last line of the file at EOF).
      const lineNo = hunk.start;
      if (lineNo >= 1 && lineNo <= state.doc.lines) {
        const from = state.doc.line(lineNo).from;
        builder.add(from, from, new GitGutterMarker(hunk));
      }
      continue;
    }
    // Added / modified: one shared marker per line of the block. Line numbers
    // only increase across hunks, so builder.add stays in ascending order.
    for (const row of hunk.added) {
      if (row.no < 1 || row.no > state.doc.lines) continue;
      const from = state.doc.line(row.no).from;
      builder.add(from, from, new GitGutterMarker(hunk));
    }
  }
  return builder.finish();
}

// Diff `oldText` (the baseline) against `newText` (the live document) and
// return one hunk per change. Every contiguous removed / added / modified
// run lands in a single hunk carrying the FULL rows of { no, text } — old
// file line number paired with new file line number — so the whole change is
// shown when any block of it is clicked. A consecutive "removed + added"
// pair is a modification merged into one hunk. Deleted lines own no current
// line, so a plain deletion records `start` = first surviving line after
// the hole (or the last line of the file at EOF).
function computeGitMarks(oldText, newText) {
  const hunks = [];
  const count = (v) => v.split("\n").length - (v.endsWith("\n") ? 1 : 0);
  const chop = (xs) => {
    const a = [...xs];
    while (a.length && a[a.length - 1] === "") a.pop();
    return a;
  };
  const newLineCount = count(newText ?? "");
  const changes = diffLines(oldText ?? "", newText ?? "");
  let oldCursor = 0; // next OLD-file line number (popup "before" numbers)
  let newCursor = 0; // next current-file line number to hand out
  // A while loop because a "removed + added" pair consumes two change blocks
  // in one iteration (the old for-loop reassigned its own counter, S2310).
  let i = 0;
  while (i < changes.length) {
    const c = changes[i];
    const n = count(c.value);
    if (c.removed) {
      const removed = chop(c.value.split("\n"));
      const next = changes[i + 1];
      if (next && next.added) {
        // remove + add pair → one "mod" hunk holding both sides in full.
        const added = chop(next.value.split("\n"));
        hunks.push({
          kind: "mod",
          removed: removed.map((t, k) => ({
            no: oldCursor + 1 + k,
            text: t,
          })),
          added: added.map((t, k) => ({
            no: newCursor + 1 + k,
            text: t,
          })),
        });
        oldCursor += n;
        newCursor += count(next.value);
        i += 2; // consume the removed block and the paired added block
      } else {
        // plain deletion: mark the first surviving line after the hole,
        // falling back to the last line of the file at EOF.
        const target = newCursor < newLineCount ? newCursor + 1 : newLineCount;
        hunks.push({
          kind: "del",
          start: target,
          removed: removed.map((t, k) => ({
            no: oldCursor + 1 + k,
            text: t,
          })),
          added: [],
        });
        oldCursor += n;
      }
      i++;
      continue;
    }
    if (c.added) {
      const added = chop(c.value.split("\n"));
      hunks.push({
        kind: "add",
        removed: [],
        added: added.map((t, k) => ({
          no: newCursor + 1 + k,
          text: t,
        })),
      });
      newCursor += n;
      i++;
      continue;
    }
    // unchanged block: both cursors advance together.
    oldCursor += n;
    newCursor += n;
    i++;
  }
  return hunks;
}

// ---- Click popup -----------------------------------------------------------

// Currently open popup along with the listeners that dismiss it, so opening
// a new one (or hiding on outside click / scroll / Esc) can detach cleanly.
let activePopup = null;

function hideGitPopup() {
  if (!activePopup) return;
  const { view, overlay, onDocClick, onScroll, onKey } = activePopup;
  view.dom.removeEventListener("click", onDocClick, true);
  view.scrollDOM.removeEventListener("scroll", onScroll);
  view.dom.removeEventListener("keydown", onKey, true);
  overlay.remove();
  activePopup = null;
}

// VS Code style popup: lists the removed/added lines of the marked change,
// anchored above the clicked line (flipped below when there is no room).
// Its left edge is flush with the clicked gutter mark (the color block),
// not offset into the line-number gutter. `event` is the gutter click
// event; it carries the DOM element of the mark we align against.
// Dismissed by clicking elsewhere, scrolling, or pressing Esc.
function showGitPopup(view, from, marker, event, t) {
  hideGitPopup();
  const {
    removed = [],
    added = [],
  } = marker;
  const overlay = document.createElement("div");
  overlay.className = "cm-git-popup";

  const title = document.createElement("div");
  title.className = "cm-git-popup-title";
  const addCount = added.length;
  const delCount = removed.length;
  title.textContent =
    marker.kind === "add"
      ? t("diff.addedLinesCount", { addCount })
      : marker.kind === "del"
        ? t("diff.deletedLinesCount", { delCount })
        : t("diff.modifiedLines", { delCount, addCount });
  overlay.appendChild(title);

  // Unified diff list: TWO line-number columns (old | new) followed by a
  // single code column. Each line shows one side only — a removed line has
  // its old number and old text (red), an added line its new number and new
  // text (green) — so the row pairs read top to bottom like a unified diff
  // while the number columns stay individually comparable.
  const makeRow = (oldNo, newNo, text, cls) => {
    const row = document.createElement("div");
    row.className = `cm-git-popup-row ${cls}`;
    const nos = document.createElement("span");
    nos.className = "cm-git-popup-nos";
    const o = document.createElement("span");
    o.className = "cm-git-popup-no";
    o.textContent = oldNo;
    const n = document.createElement("span");
    n.className = "cm-git-popup-no";
    n.textContent = newNo;
    nos.appendChild(o);
    nos.appendChild(n);
    row.appendChild(nos);
    const txt = document.createElement("span");
    txt.className = "cm-git-popup-txt";
    txt.textContent = text;
    row.appendChild(txt);
    return row;
  };
  const body = document.createElement("div");
  body.className = "cm-git-popup-body";
  if (!removed.length && !added.length) {
    const line = document.createElement("div");
    line.className = "cm-git-popup-row";
    line.textContent = t("common.emptyParenthesized");
    line.style.opacity = "0.6";
    body.appendChild(line);
  } else {
    removed.forEach((r) =>
      body.appendChild(
        makeRow(r.no != null ? String(r.no) : "", "", r.text, "cm-git-popup-del")
      )
    );
    added.forEach((a) =>
      body.appendChild(
        makeRow("", a.no != null ? String(a.no) : "", a.text, "cm-git-popup-add")
      )
    );
  }
  overlay.appendChild(body);

  const host = view.dom; // .src-editor host element (position: relative)
  host.appendChild(overlay);
  const coords = view.coordsAtPos(from);
  if (coords) {
    const hrect = host.getBoundingClientRect();
    overlay.style.visibility = "hidden";
    const h = overlay.offsetHeight;
    overlay.style.visibility = "";
    let top = coords.top - hrect.top - h - 6;
    if (top < 2) top = coords.top - hrect.top + 20;
    // Flush the popup's left edge against the clicked gutter mark: use the
    // mark's own DOM rect when the event carried one, else fall back to the
    // text coordinate minus a small overlap onto the gutter area.
    const markEl = event?.target?.closest?.(".cm-gitMark");
    let left;
    if (markEl) {
      left = markEl.getBoundingClientRect().left - hrect.left;
    } else {
      left = coords.left - hrect.left - 24;
    }
    const POPUP_W = Math.round(host.clientWidth / 2);
    const maxLeft = Math.max(4, host.clientWidth - POPUP_W - 8);
    if (left > maxLeft) left = maxLeft;
    if (left < 4) left = 4;
    overlay.style.left = `${left}px`;
    overlay.style.top = `${top}px`;
  }

  const onDocClick = (e) => {
    if (!overlay.contains(e.target) && !e.target.closest(".cm-git-gutter"))
      hideGitPopup();
  };
  const onScroll = () => hideGitPopup();
  const onKey = (e) => {
    if (e.key === "Escape" || e.key === "Esc") hideGitPopup();
  };
  view.dom.addEventListener("click", onDocClick, true);
  view.scrollDOM.addEventListener("scroll", onScroll);
  view.dom.addEventListener("keydown", onKey, true);
  activePopup = { view, overlay, onDocClick, onScroll, onKey };
}

// Theme-agnostic layout: font metrics, sizing and padding only. Colors live
// in the mode-specific modules below so switching themes swaps only colors.
const baseTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "12.5px",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    lineHeight: "1.5",
    overflow: "auto",
  },
  ".cm-content": { padding: "8px 0" },
  ".cm-line": { padding: "0 12px 0 4px" },
});

// GitHub Light syntax palette (colors lifted from GitHub's "GitHub Light
// Default" VS Code theme) for the light editor mode.
const githubLightHighlightStyle = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "#6e7781", fontStyle: "italic" },
  { tag: [t.keyword, t.moduleKeyword, t.controlKeyword, t.definitionKeyword, t.operatorKeyword], color: "#cf222e" },
  { tag: [t.string, t.special(t.string), t.character, t.regexp, t.attributeValue], color: "#0a3069" },
  { tag: [t.number, t.bool, t.null, t.atom, t.self], color: "#0550ae" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "#8250df" },
  { tag: [t.typeName, t.className, t.namespace], color: "#0550ae" },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], color: "#0550ae" },
  { tag: [t.tagName, t.definition(t.tagName)], color: "#116329" },
  { tag: t.invalid, color: "#82071e" },
]);

// Light palette: pure-white editor + gutter, subtle active-line tint.
const lightTheme = EditorView.theme({
  "&": { background: "#fff" },
  ".cm-content": { caretColor: "#1f2328" },
  ".cm-gutters": {
    background: "#fff",
    color: "#6e7781",
    borderRight: "1px solid #eaeef2",
  },
  ".cm-activeLine": { background: "rgba(0, 0, 0, 0.04)" },
  ".cm-activeLineGutter": { background: "rgba(0, 0, 0, 0.04)" },
});

// Resolve the applied theme from <html data-theme>, which App.jsx keeps in
// sync with the saved setting (dark / light / auto + system preference).
function resolveAppliedTheme() {
  return document.documentElement.getAttribute("data-theme") === "light"
    ? "light"
    : "dark";
}

// Follow live data-theme changes (theme dropdown, or "auto" reacting to the
// system) while the component is mounted.
function useAppliedTheme() {
  const [theme, setTheme] = useState(resolveAppliedTheme);
  useEffect(() => {
    const el = document.documentElement;
    const observer = new MutationObserver(() => setTheme(resolveAppliedTheme()));
    observer.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

// --- Clipboard helpers (context menu) ---------------------------------------
// @codemirror/commands and @codemirror/view expose no copy/cut/paste commands,
// so the context menu talks to the clipboard directly. The async Clipboard API
// requires a secure context; fall back to execCommand (synchronous, works on
// plain http dev servers) for copies, and the paste event for pastes.
async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Permission or insecure context: fall through to execCommand.
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } catch {
    // Nothing else we can do; the copy is best-effort.
  }
  document.body.removeChild(ta);
}

async function pasteText() {
  if (navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      // No permission granted: fall through and report nothing to paste.
    }
  }
  // execCommand('paste') needs the clipboard-read permission; listen for the
  // paste event on a temporary focused textarea to capture what arrives.
  const ta = document.createElement("textarea");
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  let got = "";
  const grab = (e) => {
    got = e.clipboardData?.getData("text") ?? "";
  };
  ta.addEventListener("paste", grab, { once: true });
  ta.focus();
  try {
    document.execCommand("paste");
  } catch {
    // Malformed call or blocked: leave got empty.
  }
  ta.removeEventListener("paste", grab);
  document.body.removeChild(ta);
  return got;
}

export default function SourceEditor({
  initialContent = "",
  lang = null,
  onChange,
  readOnly = false,
  wrap = false,
  baseline = null,
  onSave,
  onSendToAgent,
}) {
  const { t } = useI18n();
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  // Tracks the last content the read-only view actually rendered. After a
  // save the parent refetches the bytes and passes a new `initialContent`,
  // but the keyed remount already happened with the stale bytes (git fetch
  // is async), so the read-only doc is updated here instead. Editable
  // sessions skip this — re-seeding would clobber the native undo stack.
  const contentRef = useRef(initialContent);
  const theme = useAppliedTheme();
  // Right-click context menu (editable sessions only): opened from an
  // EditorView DOM handler, executed against the latest live view.
  const [ctxMenu, setCtxMenu] = useState(null); // {x, y, canUndo, canRedo, hasSel, canPaste}
  const ctxMenuRef = useRef(null);
  const ctxViewRef = useRef(null);
  const onCtxMenuRef = useRef(null);
  // Always point at the latest save handler so Mod-s saves the current draft
  // even though the keymap below is built once (and rebuilt on reconfigure).
  const saveRef = useRef(null);
  saveRef.current = onSave;
  // always see the latest prop closure (App's activeShell depends on the
  // current project/agent selection).
  const sendToAgentRef = useRef(null);
  sendToAgentRef.current = onSendToAgent;

  // Open the custom context menu at the pointer. State is snapshotted after
  // the caret-reposition dispatch (sync), so disabled flags are accurate.
  // Coordinates are clamped so the menu never overflows the viewport.
  useEffect(() => {
    onCtxMenuRef.current = (x, y, view) => {
      const state = view.state;
      ctxViewRef.current = view;
      setCtxMenu({
        x: Math.min(x, window.innerWidth - 200),
        y: Math.min(y, window.innerHeight - 300),
        canUndo: undoDepth(state) > 0,
        canRedo: redoDepth(state) > 0,
        hasSel: state.selection.ranges.some((r) => r.from < r.to),
        canPaste: !!navigator.clipboard?.readText,
      });
    };
    return () => {
      onCtxMenuRef.current = null;
    };
  }, []);

  const closeCtx = () => setCtxMenu(null);

  // Close on outside click or Escape. mousedown (not click) so a click that
  // starts outside and ends on an item still dismisses the menu first.
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target)) closeCtx();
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

  // Run a context-menu command against the latest editor view, then keep the
  // focus on the editor so typing resumes where the caret was left.
  const exec = (fn) => {
    const view = ctxViewRef.current;
    if (view) fn(view);
    closeCtx();
    ctxViewRef.current?.focus();
  };
  const onUndo = () => exec(undo);
  const onRedo = () => exec(redo);
  const onSelectAll = () => exec(selectAll);
  const onFindReplace = () => exec(openSearchPanel);
  // Hand the current selection to the agent session as raw input (no Enter),
  // mirroring the menu item's disabled state: it only makes sense with a non-
  // empty selection.
  const onCtxSendToAgent = () => {
    const view = ctxViewRef.current;
    const text = view
      ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)
      : "";
    closeCtx();
    if (text) sendToAgentRef.current?.(text);
  };
  const onCopy = async () => {
    const view = ctxViewRef.current;
    const sel = view
      ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)
      : "";
    closeCtx();
    await copyText(sel);
    ctxViewRef.current?.focus();
  };
  const onCut = async () => {
    const view = ctxViewRef.current;
    const sel = view
      ? view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)
      : "";
    // Copy first (Clipboard API is async), then wipe the selection.
    await copyText(sel);
    exec((v) => v.dispatch(v.state.replaceSelection("")));
  };
  const onPaste = async () => {
    const text = await pasteText();
    if (!text) return;
    exec((v) => v.dispatch(v.state.replaceSelection(text)));
  };

  const ctxMenuItem = (label, onClick, disabled = false, shortcut = null, title) => (
    <button
      type="button"
      className="ctx-menu-item"
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      <span className="ctx-menu-label">{label}</span>
      {shortcut && <span className="ctx-menu-shortcut">{shortcut}</span>}
    </button>
  );

  const buildExtensions = (mode) => [
    // Git change blocks sit right of the line numbers in both the read-only
    // view (HEAD vs current bytes) and the live editor (session baseline vs
    // the document being typed). Null baseline → marker-free gutter.
    lineNumbers(),
    highlightActiveLineGutter(),
    ...(baseline ? [gitGutterField(baseline, t)] : []),
    highlightActiveLine(),
    // Read-only view: no editing commands, history or change listener.
    // Edit mode: full keymap + undo/redo history + change sync, plus the
    // usual editor conveniences on top of the defaults: Mod-/ toggles a
    // line/block comment, Mod-s saves the current draft (guarded inside
    // handleSave), Mod-Enter inserts a blank line below the caret, and
    // Mod-f opens the search panel (with replace) / Mod-g jumps to the
    // next match; selected text highlights its duplicates.
    ...(readOnly
      ? [EditorView.editable.of(false)]
      : [
          history(),
          search({ top: true }),
          highlightSelectionMatches(),
          keymap.of([
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
            toggleComment,
            { key: "Mod-s", run: () => { saveRef.current?.(); return true; } },
            { key: "Mod-Enter", run: insertBlankLine },
          ]),
          // Editable sessions replace the browser's native right-click with
          // a custom menu (undo/redo, clipboard, editing helpers, save).
          EditorView.domEventHandlers({
            contextmenu: (event, view) => {
              event.preventDefault();
              // IDE convention: move the caret to the clicked position
              // unless the click landed inside the current selection.
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos != null) {
                const sel = view.state.selection;
                if (!sel.ranges.some((r) => r.from <= pos && pos <= r.to)) {
                  view.dispatch({ selection: { anchor: pos } });
                }
              }
              onCtxMenuRef.current?.(event.clientX, event.clientY, view);
            },
          }),
        ]),
    ...(wrap ? [EditorView.lineWrapping] : []),
    ...(LANG_EXT[lang] || []),
    baseTheme,
    // Light: githubLightHighlightStyle paints parsed tokens with the GitHub
    // Light palette on the white editor. Dark: oneDark ships its own.
    mode === "dark"
      ? oneDark
      : [syntaxHighlighting(githubLightHighlightStyle), lightTheme],
    ...(readOnly
      ? []
      : [
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChange?.(u.state.doc.toString());
          }),
        ]),
  ];

  useEffect(() => {
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: initialContent,
        extensions: buildExtensions(theme),
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Mount once per session; initialContent must not re-seed the document
    // later or it would clobber the native undo stack. The parent forces a
    // remount (via key) whenever the file/no-wrap content needs refreshing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang]);

  useEffect(() => {
    // Theme flipped mid-session, wrap toggled, or the git baseline changed
    // (file refreshed / a save re-syncs the session baseline): reconfigure
    // in place so the document and undo/redo history are preserved. A new
    // baseline rebuilds the gutter field against the new diff target.
    viewRef.current?.dispatch({
      effects: StateEffect.reconfigure.of(buildExtensions(theme)),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, wrap, baseline]);

  // Read-only instances follow the parent's content: post-save the parent
  // bumps the reload key and refetches (async), so the remounted editor is
  // seeded with stale bytes; swap in the fresh content when it arrives.
  useEffect(() => {
    if (!readOnly || !viewRef.current) return;
    if (contentRef.current === initialContent) return;
    contentRef.current = initialContent;
    viewRef.current.dispatch({
      changes: {
        from: 0,
        to: viewRef.current.state.doc.length,
        insert: initialContent,
      },
    });
  }, [initialContent, readOnly]);

  return (
    <>
      <div className="src-editor" ref={hostRef} />
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {ctxMenuItem(t("common.undo"), onUndo, !ctxMenu.canUndo, "Ctrl+Z")}
          {ctxMenuItem(t("common.redo"), onRedo, !ctxMenu.canRedo, "Ctrl+Y")}
          <div className="ctx-menu-divider" />
          {ctxMenuItem(t("common.cut"), onCut, !ctxMenu.hasSel, "Ctrl+X")}
          {ctxMenuItem(t("common.copy"), onCopy, !ctxMenu.hasSel, "Ctrl+C")}
          {ctxMenuItem(
            t("common.paste"),
            onPaste,
            !ctxMenu.canPaste,
            "Ctrl+V",
            ctxMenu.canPaste ? undefined : "Clipboard API unavailable - press Ctrl+V"
          )}
          <div className="ctx-menu-divider" />
          {ctxMenuItem(t("common.selectAll"), onSelectAll, false, "Ctrl+A")}
          {ctxMenuItem(t("source.findReplace"), onFindReplace, false, "Ctrl+F")}
          <div className="ctx-menu-divider" />
          {ctxMenuItem(t("agent.addToSession"), onCtxSendToAgent, !ctxMenu.hasSel)}
        </div>
      )}
    </>
  );
}