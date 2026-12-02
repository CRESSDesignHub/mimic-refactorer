import React, { useEffect, useMemo, useRef, useState } from "react";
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
import "highlight.js/styles/atom-one-dark.css";
import { api } from "../../api";
import { useI18n } from "../../i18n";

hljs.registerLanguage("go", go);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("java", java);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("json", json);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("yaml", yaml);

// Map file extension → highlight.js language id.
const EXT_LANG = {
  go: "go",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  java: "java",
  kt: "java",
  html: "xml",
  xml: "xml",
  json: "json",
  sh: "bash",
  bash: "bash",
  yaml: "yaml",
  yml: "yaml",
};

function detectLang(filePath) {
  if (!filePath) return null;
  const m = /\.([a-zA-Z0-9]+)$/.exec(filePath);
  if (!m) return null;
  return EXT_LANG[m[1].toLowerCase()] || null;
}

// Trim leading/trailing blank lines and pure comment lines when the caller
// wants the "compact whole file" view. We stay conservative: only strip
// runs of empty/comment lines at the very top or bottom, and never touch
// anything in the middle. This avoids breaking multi-line strings,
// heredocs, etc. Returns { lines, startLineOffset } where the offset tells
// how many lines were removed from the top so line numbers stay accurate.
function stripHeadTailNoise(lines, lang) {
  const isComment = commentTester(lang);
  const isBlank = (s) => s.trim() === "";
  let start = 0;
  while (start < lines.length && (isBlank(lines[start]) || isComment(lines[start]))) {
    start++;
  }
  let end = lines.length;
  while (end > start && (isBlank(lines[end - 1]) || isComment(lines[end - 1]))) {
    end--;
  }
  return { lines: lines.slice(start, end), startLineOffset: start };
}

function commentTester(lang) {
  // Line-comment prefixes only. Block comments are intentionally NOT trimmed
  // because detecting balanced /* ... */ across lines is error-prone and
  // would risk hiding real code that starts with `*`.
  const prefixes = {
    go: ["//"],
    javascript: ["//"],
    typescript: ["//"],
    java: ["//"],
    python: ["#"],
    bash: ["#"],
    yaml: ["#"],
    xml: [],
    json: [],
  };
  const list = prefixes[lang] || ["//", "#"];
  return (s) => {
    const t = s.trim();
    if (!t) return false;
    return list.some((p) => t.startsWith(p));
  };
}

// Inline source snippet viewer. Fetches lazily on first expand.
function SourcePeek({ project, where }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [whole, setWhole] = useState(false);

  const file = where?.file;
  const [from, to] = where?.line_range || [];
  const lang = useMemo(() => detectLang(file), [file]);

  async function load(nextWhole = whole) {
    if (!file) return;
    setLoading(true);
    setErr("");
    try {
      const d = await api.getSource(
        project,
        file,
        from,
        to || from,
        5,
        nextWhole
      );
      setData(d);
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }

  function onToggle(e) {
    const nowOpen = e.currentTarget.open;
    setOpen(nowOpen);
    if (nowOpen && !data && !loading) load(whole);
  }

  async function toggleWhole() {
    const next = !whole;
    setWhole(next);
    await load(next);
  }

  // Compute the (possibly trimmed) lines + per-line highlighted HTML.
  const view = useMemo(() => {
    if (!data) return null;
    let lines = data.lines;
    let startLine = data.startLine;
    if (whole) {
      const trimmed = stripHeadTailNoise(lines, lang);
      lines = trimmed.lines;
      startLine = data.startLine + trimmed.startLineOffset;
    }
    const joined = lines.join("\n");
    let htmlLines;
    if (lang) {
      try {
        const highlighted = hljs.highlight(joined, {
          language: lang,
          ignoreIllegals: true,
        }).value;
        htmlLines = highlighted.split("\n");
      } catch {
        htmlLines = lines.map(escapeHtml);
      }
    } else {
      htmlLines = lines.map(escapeHtml);
    }
    // hljs.highlight can occasionally emit fewer/more line splits due to
    // multiline tokens; pad/truncate to stay in sync with the raw line
    // count so line numbers stay aligned.
    while (htmlLines.length < lines.length) htmlLines.push("");
    if (htmlLines.length > lines.length)
      htmlLines = htmlLines.slice(0, lines.length);
    return { lines, htmlLines, startLine };
  }, [data, lang, whole]);

  if (!file) return null;
  return (
    <details className="source-peek" onToggle={onToggle} open={open}>
      <summary>{t("diff.viewSource")}</summary>
      <div className="source-peek-body">
        {loading && <div className="source-peek-msg">{t("common.loading")}</div>}
        {err && (
          <div className="source-peek-msg source-peek-err">
            {t("common.readFailed", { err })}
          </div>
        )}
        {data && view && (
          <>
            <div className="source-peek-meta">
              <span>
                {data.path} ·{" "}
                {t("diff.showingRange", {
                  from: view.startLine,
                  to: view.startLine + view.lines.length - 1,
                  total: data.totalLines,
                })}{" "}
                ·{" "}
                {t("diff.highlightRange", {
                  from: data.highlightFrom,
                  to: data.highlightTo,
                })}
                {lang ? ` · ${lang}` : ""}
              </span>
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <button className="tiny" onClick={toggleWhole}>
                  {whole ? t("review.snippet") : t("diff.fullFile")}
                </button>
                <button className="tiny" onClick={() => load(whole)}>
                  {t("common.reload")}
                </button>
              </span>
            </div>
            <pre className="source-peek-pre hljs">
              {view.htmlLines.map((html, i) => {
                const lineNo = view.startLine + i;
                const highlighted =
                  lineNo >= data.highlightFrom && lineNo <= data.highlightTo;
                return (
                  <div
                    key={lineNo}
                    className={`src-line${highlighted ? " src-hi" : ""}`}
                  >
                    <span className="src-ln">{lineNo}</span>
                    <span
                      className="src-code"
                      dangerouslySetInnerHTML={{ __html: html || " " }}
                    />
                  </div>
                );
              })}
            </pre>
          </>
        )}
      </div>
    </details>
  );
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const VERDICTS = ["keep", "externalize", "downscope", "remove", "rebuild"];
const KINDS = ["global_state", "handler", "background", "config", "cache", "io"];
// Optional external database (external storage) options for the "storage" dropdown
const STORE_OPTIONS = ["mongodb", "redis", "postgresql", "mysql", "sqlite", "etcd", "kafka"];

// Semantic i18n keys for display. The underlying JSON keeps the English
// enums so it stays compatible with the stateless-analysis skill and any
// downstream refactoring LLM; we only translate for display.
const VERDICT_LABELS = {
  keep: "verdict.keepDetailed",
  externalize: "verdict.externalizeDetailed",
  downscope: "verdict.downscopeDetailed",
  remove: "verdict.removeDetailed",
  rebuild: "verdict.rebuildDetailed",
};
const VERDICT_DESCRIPTIONS = {
  keep: "verdict.keepDesc",
  externalize: "verdict.externalizeDesc",
  downscope: "verdict.downscopeDesc",
  remove: "verdict.removeDesc",
  rebuild: "verdict.rebuildDesc",
};
const KIND_LABELS = {
  global_state: "kind.global",
  handler: "kind.handler",
  background: "kind.background",
  config: "kind.config",
  cache: "kind.cache",
  io: "kind.io",
};
const RISK_LABELS = { high: "risk.high", medium: "risk.medium", low: "risk.low" };
const FIELD_LABELS = {
  where: "review.location",
  what: "review.description",
  verdict: "verdict.title",
  reason: "verdict.reason",
  confidence: "confidence.label",
  verify: "field.verify",
  risk_level: "field.riskLevel",
  reviewed: "review.reviewed",
  note: "review.note",
};

export default function StatelessAnalysisReview({ project, toast, initialData, onDataChange, registerSave, progress, reviewAction, reviewLocked }) {
  const { t } = useI18n();
  const [raw, setRaw] = useState("");
  const [parsed, setParsed] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lastNotifiedRef = useRef(null);
  const saveRef = useRef(null);

  useEffect(() => {
    if (initialData != null) {
      const text = JSON.stringify(initialData, null, 2);
      setRaw(text);
      setParsed(initialData);
      setError("");
      return;
    }
    if (!project) return;
    (async () => {
      try {
        const data = await api.getArtifact(project, "stateless-analysis-data.json");
        const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
        setRaw(text);
        try {
          setParsed(JSON.parse(text));
          setError("");
        } catch (e) {
          setParsed(null);
          setError(e.message);
        }
      } catch (e) {
        setRaw("");
        setParsed(null);
        setError(e.message);
      }
    })();
  }, [project, initialData]);

  useEffect(() => {
    if (!onDataChange || !parsed) return;
    if (lastNotifiedRef.current === parsed) return;
    lastNotifiedRef.current = parsed;
    onDataChange(parsed);
  }, [parsed, onDataChange]);

  // Fallback: when selected_store is empty (legacy data/error), auto-fill the first
  // built-in store or the first general candidate so selected_store always has a value.
  useEffect(() => {
    if (!parsed) return;
    const proj = parsed.project || {};
    if (proj.selected_store) return;
    const fallback =
      (Array.isArray(proj.default_stores) ? proj.default_stores : [])[0] ||
      STORE_OPTIONS[0];
    if (!fallback) return;
    const next = { ...parsed, project: { ...proj, selected_store: fallback } };
    setParsed(next);
    setRaw(JSON.stringify(next, null, 2));
  }, [parsed]);

  function updateItem(idx, patch) {
    if (!parsed) return;
    const next = { ...parsed, items: [...(parsed.items || [])] };
    next.items[idx] = { ...next.items[idx], ...patch };
    setParsed(next);
    setRaw(JSON.stringify(next, null, 2));
  }

  function updateProject(patch) {
    if (!parsed) return;
    const next = {
      ...parsed,
      project: { ...(parsed.project || {}), ...patch },
    };
    setParsed(next);
    setRaw(JSON.stringify(next, null, 2));
  }

  async function save() {
    setBusy(true);
    try {
      const content = JSON.stringify(parsed, null, 2);
      await api.saveArtifact(project, "stateless-analysis-data.json", content);
      setRaw(content);
      toast(t("common.saved"));
      return { parsed, content, items: parsed?.items || [] };
    } catch (e) {
      toast(t("common.saveFailedVar", { message: e.message }), "err");
      return false;
    } finally {
      setBusy(false);
    }
  }

  saveRef.current = save;
  useEffect(() => {
    if (!registerSave) return undefined;
    registerSave((...args) => saveRef.current?.(...args));
    return () => registerSave(null);
  }, [registerSave]);

  function markAllReviewed(value) {
    if (!parsed) return;
    // New items (is_delta=true, added by stage-three delta analysis) are excluded from the review list and untouched by select-all/invert.
    const next = {
      ...parsed,
      items: (parsed.items || []).map((it) =>
        it.is_delta ? it : { ...it, reviewed: value }
      ),
    };
    setParsed(next);
    setRaw(JSON.stringify(next, null, 2));
  }

  if (!project) return <div className="empty">{t("project.selectOrImportFirst")}</div>;
  if (error && !parsed && !raw)
    return (
      <div className="empty">
        {t("analysis.triggerFirstHint", {
          file: <code>stateless-analysis-data.json</code>,
        })}
      </div>
    );

  // New items (is_delta=true, appended by stage-three delta analysis) are already set
  // to reviewed=true on completion, so they need no re-review; they're shown with an
  // "introduced" tag, but their reviewed state is locked and progress only counts non-delta.
  const visibleItems = (parsed?.items || []).map((it, idx) => ({ it, idx }));

  // Storage dropdown: project.default_stores (built-in stores) are all tagged (built-in); the rest are general candidates
  const storeConv = parsed?.project || {};
  const builtinStores = Array.isArray(storeConv.default_stores)
    ? storeConv.default_stores
    : typeof storeConv.default_stores === "string" && storeConv.default_stores
    ? [storeConv.default_stores]
    : [];
  const builtinSet = new Set(builtinStores);
  const generalStores = STORE_OPTIONS.filter((s) => !builtinSet.has(s));
  // Prefer selected_store; fall back to the first built-in store or general candidate when empty so there's always a value
  const currentStore =
    storeConv.selected_store || builtinStores[0] || generalStores[0] || "";
  const customStore =
    currentStore && !builtinSet.has(currentStore) && !STORE_OPTIONS.includes(currentStore)
      ? [currentStore]
      : [];

  return (
    <div className="tf-root">
      <div className="pw-tabs">
        <div className="pw-tab pw-tab-active">
          {t("review.list")}
          {progress && progress.total > 0 && (
            <span className="pw-tab-count">
              {progress.reviewed}/{progress.total}
            </span>
          )}
        </div>
        <span style={{ flex: 1 }} />
        <button
          className="tiny"
          onClick={() => markAllReviewed(true)}
          disabled={!!reviewLocked}
          title={t(reviewLocked ? "审核已锁定，当前不可修改" : undefined)}
        >
          {t("common.selectAll")}
        </button>
        <button
          className="tiny"
          onClick={() => markAllReviewed(false)}
          disabled={!!reviewLocked}
          title={t(reviewLocked ? "审核已锁定，当前不可修改" : undefined)}
        >
          {t("review.invert")}
        </button>
        {reviewAction ? (
          <button
            className="tiny primary"
            disabled={reviewAction.disabled}
            onClick={reviewAction.onClick}
            title={reviewAction.title || ""}
          >
            {reviewAction.label}
          </button>
        ) : (
          <button className="tiny primary" disabled={busy} onClick={save}>
            {t("common.save")}
          </button>
        )}
      </div>

      {parsed ? (
        <div className="item-list">
          <div className="tf-meta-bar">
            <span className="tf-meta-item">
              <span className="tf-meta-label">{t("review.languageColon")}</span>
              <span className="tf-meta-value">{parsed.project?.language || "-"}</span>
            </span>
            <span className="tf-meta-item">
              <span className="tf-meta-label">{t("review.frameworkColon")}</span>
              <span className="tf-meta-value">{parsed.project?.framework || "-"}</span>
            </span>
            <span className="tf-meta-item">
              <span className="tf-meta-label">{t("review.storageColon")}</span>
              <select
                value={currentStore}
                onChange={(e) =>
                  updateProject({ selected_store: e.target.value })
                }
              >
                {builtinStores.map((s) => (
                  <option key={s} value={s}>
                    {t("settings.builtinSuffix", { s })}
                  </option>
                ))}
                {generalStores.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
                {customStore.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <details className="verdict-legend">
            <summary>{t("review.fieldDescriptions")}</summary>
            <div className="legend-section">
              <div className="legend-title">{t("kind.field")}</div>
              <ul>
                <li>
                  <strong>{t("kind.globalDetailed")}</strong>
                  <span> — {t("kind.globalDesc")}</span>
                </li>
                <li>
                  <strong>{t("kind.handlerDetailed")}</strong>
                  <span> — {t("kind.handlerDesc")}</span>
                </li>
                <li>
                  <strong>{t("kind.backgroundDetailed")}</strong>
                  <span> — {t("kind.backgroundDesc")}</span>
                </li>
                <li>
                  <strong>{t("kind.configDetailed")}</strong>
                  <span> — {t("kind.configDesc")}</span>
                </li>
                <li>
                  <strong>{t("kind.cacheDetailed")}</strong>
                  <span> — {t("kind.cacheDesc")}</span>
                </li>
                <li>
                  <strong>{t("kind.ioDetailed")}</strong>
                  <span> — {t("kind.ioDesc")}</span>
                </li>
              </ul>
            </div>
            <div className="legend-section">
              <div className="legend-title">{t("verdict.field")}</div>
              <ul>
                {VERDICTS.map((v) => (
                  <li key={v}>
                    <strong>{t(VERDICT_LABELS[v])}</strong>
                    <span> — {t(VERDICT_DESCRIPTIONS[v])}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="legend-section">
              <div className="legend-title">{t("risk.levelField")}</div>
              <ul>
                <li>
                  <strong>{t("risk.high")}</strong>
                  <span> — {t("risk.highDesc")}</span>
                </li>
                <li>
                  <strong>{t("risk.medium")}</strong>
                  <span> — {t("risk.mediumDesc")}</span>
                </li>
                <li>
                  <strong>{t("risk.low")}</strong>
                  <span> — {t("risk.lowDesc")}</span>
                </li>
              </ul>
            </div>
            <div className="legend-section">
              <div className="legend-title">{t("confidence.field")}</div>
              <ul>
                <li>
                  <strong>≥ 0.9</strong>
                  <span> — {t("confidence.fullDesc")}</span>
                </li>
                <li>
                  <strong>0.7 – 0.85</strong>
                  <span> — {t("confidence.sampledDesc")}</span>
                </li>
                <li>
                  <strong>&lt; 0.7</strong>
                  <span> — {t("confidence.inferredDesc")}</span>
                </li>
              </ul>
              <div className="legend-note">
                {t("confidence.note")}
              </div>
            </div>
          </details>
          {visibleItems.map(({ it, idx }) => (
            <div className="tf-item" key={it.id || idx}>
              <div className="header-row">
                <div>
                  <span className="id">#{it.id}</span>{" "}
                  <span className="pill" title={`kind: ${it.kind}`}>
                    {t(KIND_LABELS[it.kind] || it.kind)}
                  </span>{" "}
                  <span
                    className={`pill ${
                      it.risk_level === "high"
                        ? "danger"
                        : it.risk_level === "medium"
                        ? "warn"
                        : it.risk_level === "low"
                        ? "ok"
                        : ""
                    }`}
                    title={`risk_level: ${it.risk_level}`}
                  >
                    {t("risk.level", {
                      risk: t(RISK_LABELS[it.risk_level] || it.risk_level),
                    })}
                  </span>{" "}
                  {it.is_delta && (
                    <span
                      className="pill delta"
                      title={t("refactor.deltaIntroduced")}
                    >
                      {t("refactor.introducedByRefactor")}
                    </span>
                  )}
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={!!it.reviewed}
                    disabled={!!it.is_delta || !!reviewLocked}
                    title={t(
                      it.is_delta
                        ? "改造引入项已审核，无需再次审核"
                        : reviewLocked
                        ? "审核已锁定，当前不可修改"
                        : undefined
                    )}
                    onChange={(e) =>
                      updateItem(idx, { reviewed: e.target.checked })
                    }
                  />
                  {t(FIELD_LABELS.reviewed)}
                </label>
              </div>
              <div className="where">
                <span className="tf-field-name">{t(FIELD_LABELS.where)}: </span>
                {it.where?.file}:{it.where?.line_range?.join("-")}{" "}
                <span style={{ opacity: 0.7 }}>({it.where?.symbol})</span>
              </div>
              <SourcePeek project={project} where={it.where} />
              <div className="what">
                <span className="tf-field-name">{t(FIELD_LABELS.what)}: </span>
                {it.what}
              </div>
              <div className="meta">
                <span className="tf-field-name">{t(FIELD_LABELS.verdict)}:</span>
                <select
                  value={it.verdict}
                  onChange={(e) => updateItem(idx, { verdict: e.target.value })}
                  title={t(VERDICT_DESCRIPTIONS[it.verdict] || "")}
                >
                  {VERDICTS.map((v) => (
                    <option key={v} value={v}>
                      {t(VERDICT_LABELS[v])}
                    </option>
                  ))}
                </select>
                <span className="tf-verdict-hint">
                  {t(VERDICT_DESCRIPTIONS[it.verdict])}
                </span>
                <span style={{ marginLeft: "auto" }}>
                  {t(FIELD_LABELS.confidence)}: {it.confidence}
                </span>
              </div>
              {it.reason && (
                <div style={{ marginTop: 6, color: "var(--text-muted)" }}>
                  <span className="tf-field-name">{t(FIELD_LABELS.reason)}: </span>
                  {it.reason}
                </div>
              )}
              <div className="tf-note-row">
                <label style={{ color: "var(--text-muted)" }}>
                  {t(FIELD_LABELS.note)}
                </label>
                <input
                  type="text"
                  value={it.note || ""}
                  onChange={(e) => updateItem(idx, { note: e.target.value })}
                />
              </div>
              {Array.isArray(it.post_findings) &&
                it.post_findings.length > 0 && (
                  <details className="post-findings" open>
                    <summary>
                      {t("review.reReviewRecords", {
                        count: it.post_findings.length,
                      })}
                    </summary>
                    <ul>
                      {it.post_findings.map((pf, i) => (
                        <li key={i}>
                          <span className="pf-round">
                            {t("record.roundVar", { round: pf.round })}
                          </span>{" "}
                          <span
                            className="pf-verdict"
                            title={t(VERDICT_DESCRIPTIONS[pf.verdict] || "")}
                          >
                            {t(VERDICT_LABELS[pf.verdict] || pf.verdict || "-")}
                          </span>
                          {pf.reason && (
                            <span className="pf-reason"> — {pf.reason}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
            </div>
          ))}
        </div>
      ) : (
        <div className="empty">
          {t("import.jsonParseFailed", { error })}
        </div>
      )}
    </div>
  );
}