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
import { diffLines } from "diff";
import "highlight.js/styles/atom-one-dark.css";
import { api } from "../../api";
import {
  StatusBadge,
  formatTime,
  formatDateTime,
  parseLogLine,
} from "../../Utils.jsx";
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
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
function highlightLine(line, lang) {
  if (!lang) return escapeHtml(line);
  try {
    return hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(line);
  }
}
function splitLines(s) {
  if (s == null) return [];
  const normalized = s.replace(/\r\n?/g, "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}
function buildDiffRows(oldContent, newContent, contextLines = 0) {
  const parts = diffLines(oldContent ?? "", newContent ?? "");
  const raw = [];
  let oldNo = 1;
  let newNo = 1;
  for (const part of parts) {
    const lines = splitLines(part.value);
    for (const line of lines) {
      if (part.added) {
        raw.push({ kind: "add", oldNo: null, newNo: newNo++, text: line });
      } else if (part.removed) {
        raw.push({ kind: "del", oldNo: oldNo++, newNo: null, text: line });
      } else {
        raw.push({ kind: "context", oldNo: oldNo++, newNo: newNo++, text: line });
      }
    }
  }
  if (contextLines <= 0) {
    return raw.filter((r) => r.kind !== "context");
  }
  const changedIdx = new Set();
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].kind !== "context") changedIdx.add(i);
  }
  if (changedIdx.size === 0) {
    // No changes: whole-file mode (contextLines>0) returns all rows to show the full file; diff mode (<=0) returns empty
    return contextLines > 0 ? raw : [];
  }
  const keep = new Set();
  for (const idx of changedIdx) {
    for (let i = Math.max(0, idx - contextLines); i <= Math.min(raw.length - 1, idx + contextLines); i++) {
      keep.add(i);
    }
  }
  return raw.filter((_, i) => keep.has(i));
}

const ITEM_STATUS_LABELS = {
  pending: "refactor.itemPending",
  running: "status.inProgress",
  done: "status.completed",
  failed: "status.failed",
  skipped: "status.skipped",
};

const ITEM_STATUS_CLASSES = {
  pending: "",
  running: "pw-running",
  done: "pw-passed",
  failed: "pw-failed",
  skipped: "pw-skipped",
};

const VERDICT_LABELS = {
  keep: "verdict.keep",
  externalize: "verdict.externalize",
  downscope: "verdict.downscope",
  remove: "common.delete",
  rebuild: "verdict.rebuild",
};

const TEST_RESULT_LABELS = {
  passed: "status.passed",
  failed: "status.failed",
  not_run: "test.notRun",
  blocked: "status.blocked",
};

const TEST_RESULT_CLASSES = {
  passed: "pw-passed",
  failed: "pw-failed",
  not_run: "",
  blocked: "pw-blocked",
};

const ROUND_STATUS_LABELS = {
  success: "status.completed",
  failed: "status.failed",
  rolled_back: "record.rolledBack",
};

const ROUND_STATUS_CLASSES = {
  success: "pw-passed",
  failed: "pw-failed",
  rolled_back: "pw-failed",
};

function statusBadge(status, labels, classes, t) {
  const cls = classes?.[status] || "";
  return <span className={`pw-badge ${cls}`}>{t(labels?.[status] || status || "common.unknown")}</span>;
}

function ItemStatusBadge({ status }) {
  const { t } = useI18n();
  return statusBadge(status, ITEM_STATUS_LABELS, ITEM_STATUS_CLASSES, t);
}

function TestResultBadge({ result }) {
  const { t } = useI18n();
  return statusBadge(result, TEST_RESULT_LABELS, TEST_RESULT_CLASSES, t);
}

function RoundStatusBadge({ status }) {
  const { t } = useI18n();
  return statusBadge(status, ROUND_STATUS_LABELS, ROUND_STATUS_CLASSES, t);
}

export function FileChip({ file, onClick, title, isOpen }) {
  const clickable = !!onClick;
  return (
    <span
      className="pw-change-file"
      onClick={onClick}
      title={clickable ? title || file : file}
      style={clickable ? { cursor: "pointer" } : undefined}
    >
      {clickable ? (isOpen ? "▾" : "▸") : ""} {file}
    </span>
  );
}

function SourcePeekButton({ project, file }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoading(true);
    setErr("");
    try {
      const d = await api.getSource(project, file, 1, 1, 5, true);
      setData(d);
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !data && !loading) load();
  }

  return (
    <div className="source-peek" style={{ marginTop: 6 }}>
      <button className="pw-row-toggle" onClick={toggle} aria-label={open ? t("common.collapse") : t("common.expand")}>
        {open ? "▾" : "▸"} {t("diff.viewSource")}
      </button>
      {open && (
        <div className="source-peek-body" style={{ marginTop: 6 }}>
          {loading && <div className="source-peek-msg">{t("common.loading")}</div>}
          {err && <div className="source-peek-msg source-peek-err">{t("common.readFailed", { err })}</div>}
          {data && (
            <>
              <div className="source-peek-meta">
                <span>
                  {t("source.fileLinesTotal", { path: data.path, count: data.totalLines })}
                  {data.mtime != null && ` · ${formatDateTime(data.mtime)}`}
                </span>
                <span style={{ marginLeft: "auto" }}>
                  <button className="tiny" onClick={load}>{t("common.reload")}</button>
                </span>
              </div>
              <pre className="source-peek-pre">
                {(data.lines || []).map((line, i) => {
                  const lineNo = (data.startLine || 1) + i;
                  return (
                    <div key={lineNo} className="src-line">
                      <span className="src-ln">{lineNo}</span>
                      <span className="src-code">{line || " "}</span>
                    </div>
                  );
                })}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function DiffPeekBody({ project, file }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [whole, setWhole] = useState(false);

  const lang = useMemo(() => detectLang(file), [file]);

  const rows = useMemo(() => {
    if (!data || data.binary || data.tooLarge) return null;
    return buildDiffRows(data.oldContent, data.newContent, whole ? Infinity : 0);
  }, [data, whole]);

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

  // Status text: decide by content comparison; show "no changes" when identical rather than the backend's "M"
  const statusText = useMemo(() => {
    if (!data || data.binary || data.tooLarge) return null;
    return data.oldContent !== data.newContent ? data.status || "M" : "source.noChanges";
  }, [data]);

  async function loadDiff() {
    setLoading(true);
    setErr("");
    try {
      const d = await api.getGitDiff(project, file);
      setData(d);
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }

  function toggleWhole() {
    setWhole((w) => !w);
  }

  useEffect(() => {
    if (project && file) {
      setWhole(false);
      loadDiff();
    }
  }, [project, file]);

  return (
    <div className="source-peek-body">
      {loading && <div className="source-peek-msg">{t("common.loading")}</div>}
      {err && (
        <div className="source-peek-msg source-peek-err">
          {t("common.readFailed", { err })}
        </div>
      )}
      {data && data.binary && (
        <div className="source-peek-msg">{t("diff.binaryNoPreview")}</div>
      )}
      {data && data.tooLarge && (
        <div className="source-peek-msg">
          {t("diff.fileTooLarge", { size: data.size, limit: data.limit })}
        </div>
      )}
      {data && !data.binary && !data.tooLarge && (
        <>
          <div className="source-peek-meta">
            <span>
              {t("source.fileStatusRelativeHead", { file, status: t(statusText) })}
              {data.mtime != null && ` · ${formatDateTime(data.mtime)}`}
            </span>
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              {counts && (counts.add > 0 || counts.del > 0) && (
                <>
                  <span className="src-diff-count add">+{counts.add}</span>
                  <span className="src-diff-count del">−{counts.del}</span>
                </>
              )}
              <button className="tiny" onClick={toggleWhole}>
                {whole ? t("refactor.codeChanges") : t("diff.fullFile")}
              </button>
              <button className="tiny" onClick={loadDiff}>{t("common.reload")}</button>
            </span>
          </div>
          {!loading && rows && rows.length > 0 ? (
            <pre className="source-peek-pre hljs">
              {rows.map((r, i) => (
                <div key={i} className={`src-line src-diff-line src-diff-${r.kind}`}>
                  <span className="src-ln src-diff-ln-old">{r.oldNo ?? ""}</span>
                  <span className="src-ln src-diff-ln-new">{r.newNo ?? ""}</span>
                  <span className="src-diff-marker">
                    {r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}
                  </span>
                  <span
                    className="src-code"
                    dangerouslySetInnerHTML={{ __html: highlightLine(r.text, lang) || " " }}
                  />
                </div>
              ))}
            </pre>
          ) : (
            !loading && whole && <div className="source-peek-msg">{t("diff.noContent")}</div>
          )}
        </>
      )}
    </div>
  );
}

function SnapshotSourcePeek({ project, snapshotDir, file }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const lang = useMemo(() => detectLang(file), [file]);

  const snapshotFilePath = snapshotDir ? `${snapshotDir}/${file}` : file;

  async function load() {
    setLoading(true);
    setErr("");
    try {
      const d = await api.getSource(project, snapshotFilePath, 1, 1, 5, true);
      setData(d);
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (project && snapshotDir && file) {
      load();
    }
  }, [project, snapshotDir, file]);

  return (
    <div className="source-peek-body" style={{ marginTop: 6 }}>
      <div style={{ height: 1, backgroundColor: "var(--border)", marginBottom: 8 }} />
      {loading && <div className="source-peek-msg">{t("common.loading")}</div>}
      {err && <div className="source-peek-msg source-peek-err">{t("common.readFailed", { err })}</div>}
      {data && (
        <>
          <div className="source-peek-meta">
            <span>
              {t("source.fileLinesTotal", { path: snapshotFilePath, count: data.totalLines })}
              {lang ? ` · ${lang}` : ""}
              {data.mtime != null && ` · ${formatDateTime(data.mtime)}`}
            </span>
            <span style={{ marginLeft: "auto" }}>
              <button className="tiny" onClick={load}>{t("common.reload")}</button>
            </span>
          </div>
          <pre className="source-peek-pre hljs">
            {(data.lines || []).map((line, i) => {
              const lineNo = (data.startLine || 1) + i;
              return (
                <div key={lineNo} className="src-line">
                  <span className="src-ln">{lineNo}</span>
                  <span
                    className="src-code"
                    dangerouslySetInnerHTML={{ __html: highlightLine(line, lang) || " " }}
                  />
                </div>
              );
            })}
          </pre>
        </>
      )}
    </div>
  );
}

function ItemsView({ state, project }) {
  const { t } = useI18n();
  const [statusFilter, setStatusFilter] = useState("");
  const [verdictFilter, setVerdictFilter] = useState("");
  const [q, setQ] = useState("");
  const [expandedDiff, setExpandedDiff] = useState(null);

  const summary = state.summary || {};
  const rounds = state.rounds || [];

  const items = useMemo(() => {
    const raw = state.items || {};
    if (Array.isArray(raw)) return raw.map((it, idx) => ({ id: it.id || String(idx), ...it }));
    return Object.entries(raw).map(([id, it]) => ({ id, ...it }));
  }, [state.items]);

  // Count from the items' actual status so a mismatch with summary counts doesn't distort progress
  const itemStatusCounts = useMemo(() => {
    const c = { done: 0, failed: 0, skipped: 0, pending: 0, blocked: 0 };
    for (const it of items) {
      const s = it.status;
      if (s === "running" || s === "pending") c.pending += 1;
      else if (Object.prototype.hasOwnProperty.call(c, s)) c[s] += 1;
    }
    return c;
  }, [items]);

  const hasItems = items.length > 0;
  const totalCount = hasItems ? items.length : summary.total_items || 0;
  const doneCount = hasItems ? itemStatusCounts.done : summary.done || 0;
  const failedCount = hasItems ? itemStatusCounts.failed : summary.failed || 0;
  const skippedCount = hasItems ? itemStatusCounts.skipped : summary.skipped || 0;
  // Done = the green portion: done + skipped (skipped counts as processed, matching the colors)
  const completedCount = doneCount + skippedCount;
  const progress =
    totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const statuses = useMemo(() => [...new Set(items.map((it) => it.status).filter(Boolean))], [items]);
  const verdicts = useMemo(() => [...new Set(items.map((it) => it.verdict).filter(Boolean))], [items]);

  const filtered = items.filter((it) => {
    if (statusFilter && it.status !== statusFilter) return false;
    if (verdictFilter && it.verdict !== verdictFilter) return false;
    if (!q) return true;
    const query = q.toLowerCase();
    return (
      it.id.toLowerCase().includes(query) ||
      (it.verdict || "").toLowerCase().includes(query) ||
      (it.note || "").toLowerCase().includes(query) ||
      (it.files_changed || []).some((f) => f.toLowerCase().includes(query))
    );
  });

  return (
    <div className="pw-testgen-view">
      <div className="pw-section">
        <div className="pw-section-title">{t("refactor.overallProgress")} <span className="pw-section-sub">{progress}%</span></div>
        <div className="pw-cov-overall">
          <div className="pw-cov-label">{t("status.completed")}</div>
          <div className="pw-cov-bar-wrap">
            <div className="pw-cov-bar pw-cov-bar-solid" style={{ width: `${progress}%` }} />
          </div>
          <div className="pw-cov-pct">{completedCount} / {totalCount}</div>
        </div>
        <div className="pw-status-legend" style={{ marginTop: 8 }}>
          {[
            { key: "done", label: t("status.completed"), color: "var(--success)" },
            { key: "skipped", label: t("status.skipped"), color: "var(--success)" },
            { key: "failed", label: t("status.failed"), color: "var(--danger)" },
            { key: "blocked", label: t("status.blocked"), color: "var(--danger)" },
          ].map(({ key, label, color }) => {
            const n = hasItems ? itemStatusCounts[key] || 0 : summary[key] || 0;
            const active = statusFilter === key;
            return (
              <button
                key={key}
                className={`pw-status-legend-item ${active ? "pw-slg-active" : ""} ${n === 0 ? "pw-slg-empty" : ""}`}
                onClick={() => setStatusFilter(active ? "" : key)}
                disabled={n === 0}
                title={t("refactor.filterBy", { label })}
              >
                <span className="pw-sb-dot" style={{ background: color }} />
                <span>{label}</span>
                <span className="pw-status-legend-count">{n}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="pw-section">
        <div className="pw-section-title">
          {t("refactor.list")} <span className="pw-section-sub">({filtered.length} / {items.length})</span>
          <input
            className="pw-search"
            type="text"
            placeholder={t("review.filterById")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <div className="pw-log-toolbar">
          <select className="tiny" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">{t("review.allStatuses")}</option>
            {statuses.map((s) => (
              <option key={s} value={s}>{t(ITEM_STATUS_LABELS[s] || s)}</option>
            ))}
          </select>
          <select className="tiny" value={verdictFilter} onChange={(e) => setVerdictFilter(e.target.value)}>
            <option value="">{t("review.allVerdicts")}</option>
            {verdicts.map((v) => (
              <option key={v} value={v}>{t(VERDICT_LABELS[v] || v)}</option>
            ))}
          </select>
          {(statusFilter || verdictFilter || q) && (
            <button className="tiny" onClick={() => { setStatusFilter(""); setVerdictFilter(""); setQ(""); }}>
              {t("review.clearFilters")}
            </button>
          )}
        </div>
        {filtered.length === 0 ? (
          <div className="pw-empty">{t("refactor.noMatchingItems")}</div>
        ) : (
          <div className="pw-table-wrap">
            <table className="pw-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>{t("common.status")}</th>
                  <th>{t("diff.origin")}</th>
                  <th>{t("refactor.verdict")}</th>
                  <th>{t("record.round")}</th>
                  <th>{t("diff.changedFiles")}</th>
                  <th>{t("test.results")}</th>
                  <th>{t("common.retry")}</th>
                  <th>{t("common.description")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((it) => {
                  const openFile = expandedDiff?.id === it.id ? expandedDiff?.file : null;
                  const hasFiles = (it.files_changed || []).length > 0;
                  return (
                    <React.Fragment key={it.id}>
                      <tr className={it.status === "failed" ? "pw-row-failed" : ""}>
                        <td className="pw-mono">{it.id}</td>
                        <td>{ItemStatusBadge({ status: it.status })}</td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {it.origin === "delta" ? (
                            <span
                              className="pw-chip"
                              style={{ color: "#fff", backgroundColor: "#e67e22" }}
                              title={
                                it.introduced_by_round
                                  ? t("record.fromRound", { round: it.introduced_by_round })
                                  : t("refactor.introducedByRefactor")
                              }
                            >
                              {t("refactor.introducedByRefactor")}
                            </span>
                          ) : (
                            <span className="pw-chip" style={{ opacity: 0.7 }}>{t("record.baseline")}</span>
                          )}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <span className="pw-chip pw-chip-verdict">{t(VERDICT_LABELS[it.verdict] || it.verdict)}</span>
                        </td>
                        <td>{it.round ?? "-"}</td>
                        <td>
                          {hasFiles && (
                            <div className="pw-files-list">
                              {(it.files_changed || []).map((f) => {
                                const isOpen = openFile === f;
                                return (
                                  <div key={f} className="pw-file-row">
                                    <FileChip
                                      file={f}
                                      onClick={() => setExpandedDiff(isOpen ? null : { id: it.id, file: f })}
                                      title={isOpen ? t("diff.clickViewSourceExpanded") : t("diff.clickViewSource")}
                                      isOpen={isOpen}
                                    />
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </td>
                        <td>{it.test_result ? TestResultBadge({ result: it.test_result }) : "-"}</td>
                        <td>{it.retry_count ?? 0}</td>
                        <td>{it.note || "-"}</td>
                      </tr>
                      {openFile && (
                        <tr>
                          <td colSpan={9} className="pw-row-detail">
                            <DiffPeekBody project={project} file={openFile} />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="pw-section">
        <div className="pw-section-title">{t("record.history")} <span className="pw-section-sub">({rounds.length})</span></div>
        <RoundsTimeline state={state} project={project} />
      </div>
    </div>
  );
}

// Test command: only show the hover title (full text) when the wide text is actually truncated by ellipsis
function CommandLine({ text }) {
  const { t } = useI18n();
  const ref = useRef(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setTruncated(el.scrollWidth > el.clientWidth + 1);
    check();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(check);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [text]);

  return (
    <div
      ref={ref}
      className="pw-timeline-summary pw-mono pw-timeline-cmd"
      title={truncated ? text : undefined}
    >
      <strong>{t("test.commandColon")}</strong>{text}
    </div>
  );
}

function RoundsTimeline({ state, project }) {
  const { t } = useI18n();
  const rounds = state.rounds || [];
  const [expandedDiff, setExpandedDiff] = useState(null);

  if (rounds.length === 0) {
    return <div className="pw-empty">{t("refactor.noRecords")}</div>;
  }

  return (
    <div className="pw-timeline">
      {rounds.map((r, i) => {
        const roundKey = i;
        const openFile = expandedDiff?.round === roundKey ? expandedDiff?.file : null;
        // Round kind: default is a normal refactor round; regression-fix rounds have kind=regression_fix
        const roundKind = r.kind || "refactor";
        // Expected failures (pre-existing failures matching baseline failure_fingerprints) count as "passed"; only true regressions show as "failed"
        const expectedFails = r.test_failed_expected || 0;
        const passedCount = (r.test_passed || 0) + expectedFails;
        const realFailed = (r.test_failed || 0) - expectedFails;

        return (
          <div key={roundKey} className="pw-timeline-item">
            <div className="pw-timeline-dot" />
            <div className="pw-timeline-content">
              <div className="pw-timeline-header">
                <span className="pw-timeline-title">{t("record.roundN", { n: r.round || i + 1 })}</span>
                <span
                  className="pw-chip"
                  title={roundKind === "regression_fix" ? t("record.regressionFixRound") : t("record.normalRound")}
                  style={roundKind === "regression_fix" ? { color: "#fff", backgroundColor: "#e67e22" } : { opacity: 0.75 }}
                >
                  {roundKind === "regression_fix" ? t("test.regression") : t("refactor.action")}
                </span>
                {RoundStatusBadge({ status: r.status })}
                {r.startedAt && <span className="pw-timeline-time">{formatTime(r.startedAt)}</span>}
              </div>
              {r.error && <div className="pw-timeline-error">{r.error}</div>}
              {r.rollback_reason && <div className="pw-timeline-error">{t("record.rollbackReason", { reason: r.rollback_reason })}</div>}
              {r.summary && <div className="pw-timeline-summary">{r.summary}</div>}
              {(r.item_ids || []).length > 0 && (
                <div className="pw-timeline-summary">
                  <strong>{t("test.itemsColon")}</strong>
                  {(r.item_ids || []).map((id) => (
                    <span key={id} className="pw-chip">{id}</span>
                  ))}
                </div>
              )}
              {r.test_command && (
                <CommandLine text={r.test_command} />
              )}
              {(r.test_passed != null || r.test_failed != null) && (
                <div className="pw-timeline-summary">
                  <strong>{t("test.resultsColon")}</strong>
                  {r.test_passed != null && <span style={{ color: "var(--success)" }}>{t("test.passedCount", { count: passedCount })}</span>}
                  {r.test_failed != null && <span style={{ color: "var(--danger)", marginLeft: 8 }}>{t("test.failedCount", { count: realFailed })}</span>}
                  {r.test_skipped != null && <span style={{ marginLeft: 8 }}>{t("test.skippedCount", { count: r.test_skipped })}</span>}
                  {r.test_blocked != null && <span style={{ marginLeft: 8 }}>{t("test.blockedCount", { count: r.test_blocked })}</span>}
                  {r.test_duration_seconds != null && <span style={{ marginLeft: 8, color: "var(--text-muted)" }}>{r.test_duration_seconds}s</span>}
                </div>
              )}
              {/* Incremental analysis is only shown on regression-fix rounds */}
              {r.delta_analysis && roundKind === "regression_fix" && (
                <div className="pw-timeline-summary">
                  <strong>{t("diff.incrementalColon")}</strong>
                  {(r.delta_analysis.new_items || []).length === 0 ? (
                    <span style={{ color: "var(--success)" }}>{t("diff.noAdded")}</span>
                  ) : (
                    <span style={{ color: "var(--warning)" }}>
                      {t("diff.addedItemsCount", { items: (r.delta_analysis.new_items || []).join(", ") })}
                    </span>
                  )}
                </div>
              )}
              {r.snapshot_dir && (
                <div className="pw-timeline-summary pw-mono">
                  <strong>{t("diff.snapshotColon")}</strong>{r.snapshot_dir} ({r.snapshot_type || "unknown"})
                </div>
              )}
              <div className="pw-timeline-changes">
                {Array.isArray(r.files_added) && r.files_added.length > 0 && (
                  <div>
                    <strong>{t("diff.addedColon")}</strong>
                    {r.files_added.map((f) => (
                      <FileChip key={f} file={f} />
                    ))}
                  </div>
                )}
                {Array.isArray(r.files_modified) && r.files_modified.length > 0 && (
                  <div>
                    <strong>{t("diff.beforeColon")}</strong>
                    {r.files_modified.map((f) => {
                      const isOpen = openFile === f;
                      return (
                        <FileChip
                          key={f}
                          file={f}
                          onClick={() => setExpandedDiff(isOpen ? null : { round: roundKey, file: f })}
                          title={isOpen ? t("diff.clickViewSourceExpanded") : t("diff.clickViewSource")}
                          isOpen={isOpen}
                        />
                      );
                    })}
                  </div>
                )}
                {Array.isArray(r.files_deleted) && r.files_deleted.length > 0 && (
                  <div>
                    <strong>{t("diff.deletedColon")}</strong>
                    {r.files_deleted.map((f) => (
                      <FileChip key={f} file={f} />
                    ))}
                  </div>
                )}
              </div>
              {openFile && r.snapshot_dir && (
                <SnapshotSourcePeek project={project} snapshotDir={r.snapshot_dir} file={openFile} />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LogView({ log }) {
  const { t } = useI18n();
  const [levelFilter, setLevelFilter] = useState({ INFO: true, WARN: true, ERROR: true });
  const [q, setQ] = useState("");

  const lines = (log || "").split(/\r?\n/);
  const parsed = lines.map((line) => parseLogLine(line));

  const counts = parsed.reduce((acc, p) => {
    acc[p.level] = (acc[p.level] || 0) + 1;
    return acc;
  }, {});

  const filtered = parsed.filter((p) => {
    if (!levelFilter[p.level]) return false;
    if (q && !p.raw.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  });

  const toggle = (k) => setLevelFilter((s) => ({ ...s, [k]: !s[k] }));

  return (
    <div className="pw-testgen-view">
      <div className="pw-log-toolbar">
        {["INFO", "WARN", "ERROR"].map((lv) => (
          <button
            key={lv}
            className={`pw-log-filter pw-log-filter-${lv} ${levelFilter[lv] ? "pw-lf-on" : ""}`}
            onClick={() => toggle(lv)}
          >
            {lv} <span className="pw-log-filter-count">{counts[lv] || 0}</span>
          </button>
        ))}
        <input
          className="pw-search"
          type="text"
          placeholder={t("test.searchLogContent")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <span style={{ marginLeft: "auto", color: "var(--text-muted)", fontSize: 11 }}>
          {t("diff.shownTotalLines", { shown: filtered.length, total: parsed.length })}
        </span>
      </div>
      <div className="pw-log-viewer">
        {filtered.length === 0 && <div className="pw-empty">{t("test.noMatchingLog")}</div>}
        {filtered.map((p, i) => (
          <div key={i} className={`pw-log-line pw-log-line-${p.level}`}>
            {p.ts && <span className="pw-log-ts">{p.ts}</span>}
            <span className={`pw-log-level pw-log-level-${p.level}`}>{p.level}</span>
            <span className="pw-log-msg">{p.msg}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function StatelessRefactor({ project, type, stage, stages, toast, onCompleteReview, registerSave }) {
  const { t } = useI18n();
  const [state, setState] = useState(null);
  const [logContent, setLogContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [tab, setTab] = useState("items");

  useEffect(() => {
    if (!project || !type) return;
    let dead = false;
    (async () => {
      try {
        const artifacts = await api.getStageArtifacts(project, type, stage?.key || "refactor");
        if (dead) return;
        const s = artifacts["stateless-refactor-state.json"];
        if (s != null) {
          const obj = typeof s === "string" ? JSON.parse(s) : s;
          setState(obj);
        } else {
          setState(null);
        }
        const l = artifacts["stateless-refactor.log"];
        if (l != null) {
          setLogContent(typeof l === "string" ? l : JSON.stringify(l, null, 2));
        } else {
          setLogContent("");
        }
      } catch (e) {
        if (!dead) {
          setErr(e.message);
          toast?.(t("refactor.loadFailed", { msg: e.message }), "err");
        }
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => { dead = true; };
  }, [project, type, stage?.key, stage?.status, stage?.artifactMtime]);

  // All Hooks must be called before any early-return
  const allItems = useMemo(() => {
    const raw = (state && state.items) || {};
    if (Array.isArray(raw)) return raw;
    return Object.values(raw);
  }, [state && state.items]);
  const deltaCount = allItems.filter((it) => it.origin === "delta").length;

  // Count from the items' actual status so summary and items don't diverge
  const itemStatusCounts = useMemo(() => {
    const c = { done: 0, failed: 0, skipped: 0, pending: 0, blocked: 0 };
    for (const it of allItems) {
      const s = it.status;
      if (s === "running" || s === "pending") c.pending += 1;
      else if (Object.prototype.hasOwnProperty.call(c, s)) c[s] += 1;
    }
    return c;
  }, [allItems]);

  if (loading) return <div className="pw-detail-body"><div className="pw-empty">{t("common.loading")}</div></div>;
  if (err) return <div className="pw-detail-body"><div className="pw-empty pw-err">{err}</div></div>;

  const summary = (state && state.summary) || {};
  const hasItems = allItems.length > 0;
  const total = hasItems ? allItems.length : summary.total_items || 0;
  const done = hasItems ? itemStatusCounts.done : summary.done || 0;
  const failed = hasItems ? itemStatusCounts.failed : summary.failed || 0;
  const pending = hasItems ? itemStatusCounts.pending : summary.pending || 0;
  const blocked = hasItems ? itemStatusCounts.blocked : summary.blocked || 0;
  const skipped = hasItems ? itemStatusCounts.skipped : summary.skipped || 0;
  const rounds = (state && state.rounds) || [];
  const rollbackCount = rounds.filter((r) => r.rolled_back).length;

  const tabs = [
    { key: "items", label: t("refactor.results"), available: total > 0 },
    { key: "log", label: t("test.executionLog"), available: !!logContent },
  ];

  return (
    <div className="pw-detail-body">
      <div className="pw-metrics">
        <div className="pw-metric">
          <span className="pw-metric-value">{total}</span>
          <span className="pw-metric-label">{t("refactor.items")}</span>
        </div>
        {deltaCount > 0 && (
          <div className="pw-metric">
            <span className="pw-metric-value" style={{ color: "var(--warning)" }}>{deltaCount}</span>
            <span className="pw-metric-label">{t("refactor.addedItems")}</span>
          </div>
        )}
        {pending > 0 && (
          <div className="pw-metric">
            <span className="pw-metric-value">{pending}</span>
            <span className="pw-metric-label">{t("refactor.itemPending")}</span>
          </div>
        )}
        <div className="pw-metric">
          <span className="pw-metric-value pw-passed">{done}</span>
          <span className="pw-metric-label">{t("status.completed")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-passed">{skipped}</span>
          <span className="pw-metric-label">{t("status.skipped")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-failed">{failed}</span>
          <span className="pw-metric-label">{t("status.failed")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-failed">{blocked}</span>
          <span className="pw-metric-label">{t("status.blocked")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value">{state?.meta?.round ?? 0}</span>
          <span className="pw-metric-label">{t("record.totalRounds")}</span>
        </div>
        {rollbackCount > 0 && (
          <div className="pw-metric">
            <span className="pw-metric-value pw-failed">{rollbackCount}</span>
            <span className="pw-metric-label">{t("record.rollbackCount")}</span>
          </div>
        )}
      </div>

      <div className="pw-tabs">
        {tabs.map((item) => (
          <button
            key={item.key}
            className={`pw-tab ${tab === item.key ? "pw-tab-active" : ""} ${!item.available ? "pw-tab-empty" : ""}`}
            onClick={() => setTab(item.key)}
          >
            {t(item.label)}
            {!item.available && <span className="pw-tab-badge">{t("common.notGenerated")}</span>}
          </button>
        ))}
      </div>

      <div className="pw-tab-panel">
        {tab === "items" &&
          (state ? (
            <ItemsView state={state} project={project} />
          ) : (
            <div className="pw-empty">{t("refactor.noRecords")}</div>
          ))}
        {tab === "log" && (logContent ? <LogView log={logContent} /> : <div className="pw-empty">{t("test.noExecutionLog")}</div>)}
      </div>
    </div>
  );
}
