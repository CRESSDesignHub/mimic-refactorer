import React, { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { TruncatedTitle, parseLogLine } from "../../Utils.jsx";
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

function FileChip({ file, onClick, title, isOpen }) {
  return (
    <span
      className="pw-change-file"
      onClick={onClick}
      title={title || file}
      style={onClick ? { cursor: "pointer" } : undefined}
    >
      {isOpen ? "▾" : "▸"} {file}
    </span>
  );
}

function SourcePeekBody({ project, file }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const lang = useMemo(() => detectLang(file), [file]);

  async function load() {
    if (!file) return;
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

  useEffect(() => {
    if (project && file) {
      load();
    }
  }, [project, file]);

  const view = useMemo(() => {
    if (!data) return null;
    const lines = data.lines || [];
    const startLine = data.startLine || 1;
    let htmlLines;
    if (lang) {
      try {
        const highlighted = hljs.highlight(lines.join("\n"), {
          language: lang,
          ignoreIllegals: true,
        }).value;
        htmlLines = highlighted.split("\n");
      } catch {
        htmlLines = lines.map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
      }
    } else {
      htmlLines = lines.map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    }
    while (htmlLines.length < lines.length) htmlLines.push("");
    if (htmlLines.length > lines.length) htmlLines = htmlLines.slice(0, lines.length);
    return { lines, htmlLines, startLine };
  }, [data, lang]);

  return (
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
              {data.path} · {t("diff.totalLinesN", { n: data.totalLines })}
              {lang ? ` · ${lang}` : ""}
            </span>
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              <button className="tiny" onClick={load}>{t("common.reload")}</button>
            </span>
          </div>
          <pre className="source-peek-pre hljs">
            {view.htmlLines.map((html, i) => {
              const lineNo = view.startLine + i;
              return (
                <div key={lineNo} className="src-line">
                  <span className="src-ln">{lineNo}</span>
                  <span className="src-code" dangerouslySetInnerHTML={{ __html: html || " " }} />
                </div>
              );
            })}
          </pre>
        </>
      )}
    </div>
  );
}

function TestPlanView({ plan, project }) {
  const { t } = useI18n();
  const [caseFilter, setCaseFilter] = useState("");
  const [dimFilter, setDimFilter] = useState("");
  const [expandedCase, setExpandedCase] = useState(null);
  if (!plan) return <div className="pw-empty">{t("test.noPlan")}</div>;

  const meta = plan.meta || {};
  const dimensions = plan.dimensions || plan.coverage_dimensions || plan.coverage || [];
  const cases = plan.cases || [];
  const itemCaseMap = plan.item_case_map || {};

  const dimCoverage = new Map();
  for (const d of dimensions) {
    const name = typeof d === "string" ? d : d.name;
    if (name) dimCoverage.set(name, 0);
  }
  for (const c of cases) {
    for (const dn of c.dimensions || []) {
      if (dimCoverage.has(dn)) dimCoverage.set(dn, dimCoverage.get(dn) + 1);
    }
  }

  const filteredCases = cases.filter((c) => {
    if (dimFilter && !(c.dimensions || []).includes(dimFilter)) return false;
    if (!caseFilter) return true;
    const q = caseFilter.toLowerCase();
    return (
      (c.id || "").toLowerCase().includes(q) ||
      (c.description || "").toLowerCase().includes(q) ||
      (c.file || "").toLowerCase().includes(q) ||
      (c.function || "").toLowerCase().includes(q)
    );
  });

  const itemIds = Object.keys(itemCaseMap);

  return (
    <div className="pw-testgen-view">
      {(meta.test_framework || meta.test_command || meta.test_dir) && (
        <div className="pw-kv-grid">
          {meta.project_language && <div className="pw-kv"><span className="pw-kv-k">{t("settings.language")}</span><TruncatedTitle className="pw-kv-v" text={meta.project_language} /></div>}
          {meta.project_framework && <div className="pw-kv"><span className="pw-kv-k">{t("common.framework")}</span><TruncatedTitle className="pw-kv-v" text={meta.project_framework} /></div>}
          {meta.test_framework && <div className="pw-kv"><span className="pw-kv-k">{t("test.framework")}</span><TruncatedTitle className="pw-kv-v" text={meta.test_framework} /></div>}
          {meta.test_dir && <div className="pw-kv"><span className="pw-kv-k">{t("test.directory")}</span><TruncatedTitle className="pw-kv-v pw-mono" text={meta.test_dir} /></div>}
          {meta.test_command && <div className="pw-kv pw-kv-wide"><span className="pw-kv-k">{t("test.command")}</span><TruncatedTitle className="pw-kv-v pw-mono" text={meta.test_command} /></div>}
          {meta.coverage_command && <div className="pw-kv pw-kv-wide"><span className="pw-kv-k">{t("test.coverageCommand")}</span><TruncatedTitle className="pw-kv-v pw-mono" text={meta.coverage_command} /></div>}
        </div>
      )}

      {dimensions.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">{t("test.coverageDimensions")}</div>
          <div className="pw-dim-list">
            {dimensions.map((d, i) => {
              const name = typeof d === "string" ? d : d.name;
              const desc = typeof d === "string" ? "" : d.description || "";
              const count = dimCoverage.get(name) || 0;
              const active = dimFilter === name;
              return (
                <button
                  key={i}
                  className={`pw-dim-item ${active ? "pw-dim-active" : ""}`}
                  onClick={() => setDimFilter(active ? "" : name)}
                  title={active ? t("test.clickClearFilter") : t("test.clickFilterDimension")}
                >
                  <div className="pw-dim-head">
                    <span className="pw-dim-name" title={name}>{name}</span>
                    <span className="pw-dim-count">{t("test.caseCount", { count })}</span>
                  </div>
                  {desc && <div className="pw-dim-desc">{desc}</div>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {cases.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">
            {t("test.cases")} <span className="pw-section-sub">({filteredCases.length} / {cases.length})</span>
            <input
              className="pw-search"
              type="text"
              placeholder={t("review.filterById")}
              value={caseFilter}
              onChange={(e) => setCaseFilter(e.target.value)}
            />
            {dimFilter && (
              <button className="tiny" onClick={() => setDimFilter("")}>{t("test.clearDimension", { dim: dimFilter })}</button>
            )}
          </div>
          <div className="pw-table-wrap">
            <table className="pw-table">
              <thead>
                <tr>
                  <th style={{ whiteSpace: "nowrap" }}>ID</th>
                  <th>{t("common.description")}</th>
                  <th>{t("test.fileFunction")}</th>
                  <th>Items</th>
                  <th>{t("test.dimensions")}</th>
                  <th>{t("test.expected")}</th>
                </tr>
              </thead>
              <tbody>
                {filteredCases.map((c) => {
                  const isOpen = expandedCase === c.id;
                  return (
                    <React.Fragment key={c.id}>
                      <tr key={c.id}>
                        <td className="pw-mono" style={{ whiteSpace: "nowrap" }}>{c.id}</td>
                        <td>{c.description}</td>
                        <td>
                          <FileChip
                            file={c.file}
                            onClick={() => setExpandedCase(isOpen ? null : c.id)}
                            title={isOpen ? t("diff.clickViewSourceExpanded") : t("diff.clickViewSource")}
                            isOpen={isOpen}
                          />
                          {c.function && <div className="pw-mono pw-cell-fn">{c.function}</div>}
                        </td>
                        <td>
                          {(c.item_ids || []).map((id) => (
                            <span key={id} className="pw-chip">{id}</span>
                          ))}
                        </td>
                        <td>
                          {(c.dimensions || []).map((d) => (
                            <span key={d} className="pw-chip pw-chip-dim">{d}</span>
                          ))}
                        </td>
                        <td>
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            <span className={`pw-badge ${c.expected === "fail" ? "pw-failed" : "pw-passed"}`}>
                              {c.expected === "fail" ? t("test.expectedFail") : t("test.expectedPass")}
                            </span>
                            {c.pre_refactor_only && (
                              <span
                                className="pw-badge pw-skipped"
                                title={t("test.preRefactorOnlyHint")}
                              >
                                {t("test.preRefactorOnly")}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr>
                          <td colSpan={6} className="pw-row-detail">
                            <SourcePeekBody project={project} file={c.file} />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {itemIds.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">{t("test.itemCaseMapping")} <span className="pw-section-sub">({t("test.itemCountN", { n: itemIds.length })})</span></div>
          <div className="pw-item-map">
            {itemIds.map((id) => (
              <div key={id} className="pw-item-map-row">
                <span className="pw-chip pw-chip-item">{id}</span>
                <span className="pw-arrow">→</span>
                <div className="pw-item-map-cases">
                  {(itemCaseMap[id] || []).length > 0 ? (
                    (itemCaseMap[id] || []).map((cid) => (
                      <span key={cid} className="pw-chip pw-mono">{cid}</span>
                    ))
                  ) : (
                    <span className="pw-chip pw-chip-null">NULL</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function TestBaselineView({ baseline }) {
  const { t } = useI18n();
  const [statusFilter, setStatusFilter] = useState("");
  const [expandedRow, setExpandedRow] = useState(null);
  if (!baseline) return <div className="pw-empty">{t("test.noBaselineResults")}</div>;

  const meta = baseline.meta || {};
  const results = baseline.results || [];
  const coverage = baseline.coverage || null;
  const fingerprints = baseline.failure_fingerprints || [];

  const counts = { passed: 0, failed: 0, skipped: 0, blocked: 0 };
  for (const r of results) {
    if (counts[r.status] != null) counts[r.status]++;
  }

  const filtered = statusFilter ? results.filter((r) => r.status === statusFilter) : results;

  const totalDurationMs = results.reduce((s, r) => s + (r.duration_ms || 0), 0);

  const statusPill = (s) => {
    const map = {
      passed: "pw-passed",
      failed: "pw-failed",
      skipped: "pw-skipped",
      blocked: "pw-blocked",
    };
    const label = t({ passed: "status.passed", failed: "status.failed", skipped: "status.skipped", blocked: "status.blocked" }[s] || s);
    return <span className={`pw-badge ${map[s] || ""}`}>{label}</span>;
  };

  return (
    <div className="pw-testgen-view">
      <div className="pw-kv-grid">
        {meta.executed_at && <div className="pw-kv"><span className="pw-kv-k">{t("test.executionTime")}</span><span className="pw-kv-v">{meta.executed_at}</span></div>}
        {meta.duration_seconds != null && <div className="pw-kv"><span className="pw-kv-k">{t("test.totalDuration")}</span><span className="pw-kv-v">{meta.duration_seconds}s</span></div>}
        {meta.test_command && <div className="pw-kv pw-kv-wide"><span className="pw-kv-k">{t("test.command")}</span><span className="pw-kv-v pw-mono">{meta.test_command}</span></div>}
        {meta.coverage_output && <div className="pw-kv pw-kv-wide"><span className="pw-kv-k">{t("test.coverageOutput")}</span><span className="pw-kv-v pw-mono">{meta.coverage_output}</span></div>}
      </div>

      {results.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">{t("test.executionResults")}</div>
          <div className="pw-status-bar">
            {["passed", "failed", "skipped", "blocked"].map((s) => {
              const n = counts[s];
              if (!n) return null;
              const pct = (n / results.length) * 100;
              const cls = { passed: "pw-sb-passed", failed: "pw-sb-failed", skipped: "pw-sb-skipped", blocked: "pw-sb-blocked" }[s];
              return (
                <div
                  key={s}
                  className={`pw-status-seg ${cls}`}
                  style={{ width: `${pct}%` }}
                  title={`${s}: ${n} (${pct.toFixed(1)}%)`}
                />
              );
            })}
          </div>
          <div className="pw-status-legend">
            {["passed", "failed", "skipped", "blocked"].map((s) => (
              <button
                key={s}
                className={`pw-status-legend-item ${statusFilter === s ? "pw-slg-active" : ""} ${counts[s] === 0 ? "pw-slg-empty" : ""}`}
                onClick={() => setStatusFilter(statusFilter === s ? "" : s)}
                disabled={counts[s] === 0}
              >
                <span className={`pw-sb-dot pw-sb-dot-${s}`} />
                <span>{t({ passed: "status.passed", failed: "status.failed", skipped: "status.skipped", blocked: "status.blocked" }[s])}</span>
                <span className="pw-status-legend-count">{counts[s]}</span>
              </button>
            ))}
            {statusFilter && (
              <button className="tiny" onClick={() => setStatusFilter("")}>{t("review.clearFilters")}</button>
            )}
          </div>
        </div>
      )}

      {coverage && (coverage.overall_percent != null || Object.keys(coverage.per_file || {}).length > 0) && (
        <div className="pw-section">
          <div className="pw-section-title">{t("test.coverage")}</div>
          {coverage.overall_percent != null && (
            <div className="pw-cov-overall">
              <div className="pw-cov-label">{t("test.overallCoverage")}</div>
              <div className="pw-cov-bar-wrap">
                <div className="pw-cov-bar" style={{ width: `${Math.min(100, coverage.overall_percent)}%` }} />
              </div>
              <div className="pw-cov-pct">{coverage.overall_percent}%</div>
            </div>
          )}
          {coverage.per_file && (
            <div className="pw-cov-file-list">
              {Object.entries(coverage.per_file).map(([f, pct]) => (
                <div key={f} className="pw-cov-file-row">
                  <span className="pw-mono pw-cov-file-name">{f}</span>
                  <div className="pw-cov-bar-wrap">
                    <div className="pw-cov-bar" style={{ width: `${Math.min(100, pct)}%` }} />
                  </div>
                  <span className="pw-cov-pct">{pct}%</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {results.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">
            {t("test.caseResults")} <span className="pw-section-sub">({filtered.length} / {results.length})</span>
            <span style={{ marginLeft: "auto", color: "var(--text-muted)", fontSize: 11 }}>
              {t("test.cumulativeMs", { ms: totalDurationMs.toLocaleString() })}
            </span>
          </div>
          <div className="pw-table-wrap">
            <table className="pw-table">
              <thead>
                <tr>
                  <th style={{ width: 24 }}></th>
                  <th>Case ID</th>
                  <th>{t("common.status")}</th>
                  <th>{t("test.elapsed")}</th>
                  <th>{t("test.failReasonFingerprint")}</th>
                  <th>{t("test.flag")}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => {
                  const hasDetail = r.stdout || r.stderr;
                  const isOpen = expandedRow === r.case_id;
                  return (
                    <React.Fragment key={r.case_id}>
                      <tr className={r.status === "failed" ? "pw-row-failed" : ""}>
                        <td>
                          {hasDetail && (
                            <button
                              className="pw-row-toggle"
                              onClick={() => setExpandedRow(isOpen ? null : r.case_id)}
                              aria-label={isOpen ? t("common.collapse") : t("common.expand")}
                            >{isOpen ? "▾" : "▸"}</button>
                          )}
                        </td>
                        <td className="pw-mono">{r.case_id}</td>
                        <td>{statusPill(r.status)}</td>
                        <td className="pw-mono">{r.duration_ms != null ? `${r.duration_ms} ms` : "-"}</td>
                        <td>
                          {r.failure_reason && <div className="pw-fail-reason">{r.failure_reason}</div>}
                          {r.failure_fingerprint && (
                            <div className="pw-fingerprint-tag" title={r.failure_fingerprint}>
                              {String(r.failure_fingerprint).slice(0, 24)}…
                            </div>
                          )}
                        </td>
                        <td>
                          {r.is_preexisting && <span className="pw-badge pw-skipped">{t("test.baselineExist")}</span>}
                        </td>
                      </tr>
                      {isOpen && hasDetail && (
                        <tr>
                          <td colSpan={6} className="pw-row-detail">
                            {r.stdout && (
                              <div>
                                <div className="pw-io-label">stdout</div>
                                <pre className="pw-io-pre">{r.stdout}</pre>
                              </div>
                            )}
                            {r.stderr && (
                              <div>
                                <div className="pw-io-label">stderr</div>
                                <pre className="pw-io-pre">{r.stderr}</pre>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {fingerprints.length > 0 && (
        <div className="pw-section">
          <div className="pw-section-title">{t("test.fingerprintGroups")} <span className="pw-section-sub">({fingerprints.length})</span></div>
          <div className="pw-fp-list">
            {fingerprints.map((fp, i) => (
              <div key={i} className="pw-fp-item">
                <div className="pw-fp-header">
                  <span className="pw-mono">{fp.case_id || `#${i + 1}`}</span>
                  {fp.verdict && <span className="pw-chip pw-chip-verdict">{fp.verdict}</span>}
                  {fp.is_preexisting && <span className="pw-badge pw-skipped">{t("test.baselineExist")}</span>}
                </div>
                {fp.failure_reason && <div className="pw-fp-reason">{fp.failure_reason}</div>}
                {fp.failure_fingerprint && <div className="pw-mono pw-fp-hash">{fp.failure_fingerprint}</div>}
                {fp.recommendation && <div className="pw-fp-rec">💡 {fp.recommendation}</div>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function TestLogView({ log }) {
  const { t } = useI18n();
  const [levelFilter, setLevelFilter] = useState({ INFO: true, WARN: true, ERROR: true });
  const [q, setQ] = useState("");

  const lines = (log || "").split(/\r?\n/);
  const parsed = lines.map((line) => parseLogLine(line));

  const counts = parsed.reduce(
    (acc, p) => { acc[p.level] = (acc[p.level] || 0) + 1; return acc; },
    {}
  );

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
          {t("diff.shownTotalLinesN", { n: filtered.length, total: parsed.length })}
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

export default function StatelessTestgen({ project, type, stage }) {
  const { t } = useI18n();
  const [plan, setPlan] = useState(null);
  const [baseline, setBaseline] = useState(null);
  const [logContent, setLogContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [tab, setTab] = useState("plan");

  useEffect(() => {
    if (!project || !type) return;
    let dead = false;
    (async () => {
      try {
        const artifacts = await api.getStageArtifacts(project, type, stage?.key || "testgen");
        if (dead) return;
        const p = artifacts["stateless-test-plan.json"];
        if (p != null) {
          const obj = typeof p === "string" ? JSON.parse(p) : p;
          setPlan(obj);
        } else {
          setPlan(null);
        }
        const b = artifacts["stateless-test-baseline.json"];
        if (b != null) {
          const obj = typeof b === "string" ? JSON.parse(b) : b;
          setBaseline(obj);
        } else {
          setBaseline(null);
        }
        const l = artifacts["stateless-testgen.log"];
        if (l != null) {
          setLogContent(typeof l === "string" ? l : JSON.stringify(l, null, 2));
        } else {
          setLogContent("");
        }
      } catch (e) {
        if (!dead) setErr(e.message);
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => { dead = true; };
  }, [project, type, stage?.key, stage?.status, stage?.artifactMtime]);

  if (loading) return <div className="pw-detail-body"><div className="pw-empty">{t("common.loading")}</div></div>;
  if (err) return <div className="pw-detail-body"><div className="pw-empty pw-err">{err}</div></div>;

  const meta = baseline?.meta || {};
  const planMeta = plan?.meta || {};
  const framework = planMeta.test_framework || plan?.framework || meta?.framework || "";
  const totalCases = planMeta.total_cases ?? meta?.total_cases ?? meta?.total ?? plan?.cases?.length ?? 0;
  const passed = meta?.passed ?? 0;
  const failed = meta?.failed ?? 0;
  const skipped = meta?.skipped ?? 0;
  const blocked = meta?.blocked ?? 0;

  const tabs = [
    { key: "plan", label: t("test.plan"), available: !!plan },
    { key: "baseline", label: t("test.baselineResults"), available: !!baseline },
    { key: "log", label: t("test.executionLog"), available: !!logContent },
  ];

  return (
    <div className="pw-detail-body">
      <div className="pw-metrics">
        {framework && <div className="pw-metric"><TruncatedTitle className="pw-metric-value" text={framework.replace(/[（(][^（）()]*[）)]/g, "").trim()} /><span className="pw-metric-label">{t("test.framework")}</span></div>}
        <div className="pw-metric"><span className="pw-metric-value">{totalCases}</span><span className="pw-metric-label">{t("test.cases")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value pw-passed">{passed}</span><span className="pw-metric-label">{t("status.passed")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value pw-failed">{failed}</span><span className="pw-metric-label">{t("status.failed")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value pw-failed">{blocked}</span><span className="pw-metric-label">{t("status.blocked")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value">{skipped}</span><span className="pw-metric-label">{t("status.skipped")}</span></div>
      </div>

      <div className="pw-tabs">
        {tabs.map((tb) => (
          <button
            key={tb.key}
            className={`pw-tab ${tab === tb.key ? "pw-tab-active" : ""} ${!tb.available ? "pw-tab-empty" : ""}`}
            onClick={() => setTab(tb.key)}
          >
            {tb.label}
            {!tb.available && <span className="pw-tab-badge">{t("common.notGenerated")}</span>}
          </button>
        ))}
      </div>

      <div className="pw-tab-panel">
        {tab === "plan" && <TestPlanView plan={plan} project={project} />}
        {tab === "baseline" && <TestBaselineView baseline={baseline} />}
        {tab === "log" && (logContent ? <TestLogView log={logContent} /> : <div className="pw-empty">{t("test.noExecutionLog")}</div>)}
      </div>
    </div>
  );
}