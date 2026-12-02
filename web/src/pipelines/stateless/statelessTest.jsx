import React, { Fragment, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { FileChip, DiffPeekBody } from "./statelessRefactor";

const VERDICT_LABELS = {
  keep: "verdict.keep",
  externalize: "verdict.externalize",
  downscope: "verdict.downscope",
  remove: "common.delete",
  rebuild: "verdict.rebuild",
};

// Stateless score → display color (four tiers red/yellow/blue/green, matching the HTML report score card)
function scoreClass(score) {
  if (score == null) return "";
  if (score >= 90) return "pw-score-excellent";
  if (score >= 70) return "pw-score-good";
  if (score >= 55) return "pw-score-warning";
  return "pw-score-danger";
}

function parseItems(data) {
  if (!data) return [];
  const items = data.items;
  if (Array.isArray(items)) return items;
  // Also accept items as an object (id -> item)
  if (items && typeof items === "object") return Object.entries(items).map(([id, it]) => ({ id, ...it }));
  return [];
}

function getItemId(it) {
  return it.id || it.uuid || it.name || null;
}

function getItemLocation(it) {
  return it.where?.file || it.file || it.location || it.source_file || it.path || "-";
}

function getItemDescription(it) {
  return it.what || it.description || it.title || it.summary || it.reason || it.note || "-";
}

function getItemVerdict(it) {
  return it.verdict || it.recommended_verdict || it.target_verdict || "-";
}

function countByVerdict(items) {
  const counts = { keep: 0, externalize: 0, downscope: 0, remove: 0, rebuild: 0 };
  for (const it of items) {
    const v = getItemVerdict(it);
    if (counts[v] != null) counts[v]++;
  }
  return counts;
}

function computeDiff(beforeItems, afterItems) {
  const beforeById = new Map();
  for (const it of beforeItems) {
    const id = getItemId(it);
    if (id) beforeById.set(id, it);
  }

  const afterById = new Map();
  for (const it of afterItems) {
    const id = getItemId(it);
    if (id) afterById.set(id, it);
  }

  // Kept items = items with verdict=keep (kept before and after refactoring;
  // prefer the latest version from the post-refactor analysis when displaying).
  const resolved = [];
  const remaining = [];
  for (const [id, it] of beforeById) {
    const cur = afterById.get(id) || it;
    if (getItemVerdict(cur) === "keep") {
      remaining.push(cur);
    } else if (!afterById.has(id)) {
      // A baseline issue item gone from the post-refactor analysis: fixed
      resolved.push(it);
    }
  }

  // New items = found by this round's post analysis and need to go back to
  // stage three for further refactoring (verdict != keep), including remaining
  // issues, unfinished baseline items, and new risks - all enter the
  // regression round. keep items stay in remaining even when newly surfaced.
  const newRisks = [];
  const inRemaining = new Set(remaining.map((it) => getItemId(it)));
  for (const [id, it] of afterById) {
    if (getItemVerdict(it) === "keep") {
      if (!inRemaining.has(id)) remaining.push(it);
    } else {
      newRisks.push(it);
    }
  }

  return { resolved, remaining, newRisks };
}

function ItemList({ title, items, project }) {
  const { t } = useI18n();
  const [expandedFile, setExpandedFile] = useState(null);
  if (!items || items.length === 0) return null;
  return (
    <div className="pw-section">
      <div className="pw-section-title">
        {title} <span className="pw-section-sub">({items.length})</span>
      </div>
      <div className="pw-table-wrap">
        <table className="pw-table">
          <thead>
            <tr>
              <th style={{ whiteSpace: "nowrap", width: "1%" }}>ID</th>
              <th style={{ whiteSpace: "nowrap", width: "1%" }}>{t("refactor.verdict")}</th>
              <th>{t("common.file")}</th>
              <th>{t("common.description")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it, idx) => {
              const file = getItemLocation(it);
              const isOpen = expandedFile === file && file !== "-";
              const canOpen = !!file && file !== "-";
              const desc = getItemDescription(it);
              return (
                <Fragment key={getItemId(it) || `item-${idx}`}>
                  <tr>
                    <td className="pw-mono" style={{ whiteSpace: "nowrap", width: "1%" }}>{getItemId(it) || "-"}</td>
                    <td style={{ whiteSpace: "nowrap", width: "1%" }}>
                      <span className="pw-chip pw-chip-verdict">
                        {t(VERDICT_LABELS[getItemVerdict(it)]) || getItemVerdict(it)}
                      </span>
                    </td>
                    <td style={{ whiteSpace: "nowrap", width: "1%" }}>
                      {canOpen ? (
                        <FileChip
                          file={file}
                          onClick={() => setExpandedFile(isOpen ? null : file)}
                          title={isOpen ? t("diff.clickViewSourceExpanded") : t("diff.clickViewSource")}
                          isOpen={isOpen}
                        />
                      ) : (
                        <span className="pw-mono">{file}</span>
                      )}
                    </td>
                    <td
                      className="pw-desc-cell"
                      onMouseEnter={(e) => {
                        const el = e.currentTarget.querySelector(".pw-desc-text");
                        if (!el) return;
                        if (el.scrollWidth > el.clientWidth) el.title = desc;
                        else el.removeAttribute("title");
                      }}
                    >
                      <span className="pw-desc-text">{desc}</span>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={4} className="pw-row-detail">
                        <DiffPeekBody project={project} file={file} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function StatelessTest({ project, type, stage, toast }) {
  const { t } = useI18n();
  const [beforeData, setBeforeData] = useState(null);
  const [afterData, setAfterData] = useState(null);
  const [reportHtml, setReportHtml] = useState("");
  const [reportRaw, setReportRaw] = useState("");
  const [reportOpen, setReportOpen] = useState(false);
  const [reportLoading, setReportLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [diffStats, setDiffStats] = useState(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsFile, setStatsFile] = useState(null);

  useEffect(() => {
    if (!reportOpen) return;
    const handler = (e) => { if (e.key === "Escape") setReportOpen(false); };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [reportOpen]);

  useEffect(() => {
    if (!project || !type) return;
    let dead = false;
    (async () => {
      try {
        const afterRaw = await api.getStageArtifacts(project, type, stage?.key || "test");
        if (dead) return;

        // stateless-analysis-data.json is now included in the stage artifacts
        const beforeParsed = afterRaw?.["stateless-analysis-data.json"] != null
          ? (typeof afterRaw["stateless-analysis-data.json"] === "string" ? JSON.parse(afterRaw["stateless-analysis-data.json"]) : afterRaw["stateless-analysis-data.json"])
          : null;
        setBeforeData(beforeParsed);

        const afterParsed = afterRaw?.["stateless-analysis-post-data.json"] != null
          ? (typeof afterRaw["stateless-analysis-post-data.json"] === "string"
              ? JSON.parse(afterRaw["stateless-analysis-post-data.json"])
              : afterRaw["stateless-analysis-post-data.json"])
          : null;
        setAfterData(afterParsed);

        const report = afterRaw?.["stateless-analysis-post-report.html"];
        if (typeof report === "string") {
          setReportRaw(report);
        } else {
          setReportRaw("");
        }
      } catch (e) {
        if (!dead) setErr(e.message);
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => { dead = true; };
  }, [project, type, stage?.key, stage?.status, stage?.artifactMtime]);

  // Source-change stats between before/after refactor (computed by git; projects without .git return isRepo:false and are hidden)
  useEffect(() => {
    if (!project) return;
    let dead = false;
    (async () => {
      try {
        const s = await api.getRefactorDiffStats(project);
        if (!dead && s && s.isRepo) setDiffStats(s);
      } catch {
        // Keep null when git is unavailable; the frontend hides the stats section
      }
    })();
    return () => { dead = true; };
  }, [project]);

  const beforeItems = useMemo(() => parseItems(beforeData), [beforeData]);
  const afterItems = useMemo(() => parseItems(afterData), [afterData]);
  const diff = useMemo(() => computeDiff(beforeItems, afterItems), [beforeItems, afterItems]);

  // The summary-bar headline counts only source files (excluding tests); diffStats.files/lines include tests.
  const diffSrcStats = useMemo(() => {
    const src = (diffStats?.perFile || []).filter((f) => f.type !== "test");
    return {
      files: {
        added: src.filter((f) => f.status === "A").length,
        modified: src.filter((f) => f.status === "M").length,
        deleted: src.filter((f) => f.status === "D").length,
      },
      lines: {
        added: src.reduce((s, f) => s + (f.added || 0), 0),
        deleted: src.reduce((s, f) => s + (f.deleted || 0), 0),
      },
    };
  }, [diffStats]);

  const beforeScore = beforeData?.project?.stateless_score;
  const afterScore = afterData?.project?.stateless_score;

  const beforeCounts = useMemo(() => countByVerdict(beforeItems), [beforeItems]);
  const afterCounts = useMemo(() => countByVerdict(afterItems), [afterItems]);

  async function handleOpenReport() {
    setReportLoading(true);
    try {
      const html = reportRaw || await api.getArtifact(project, "stateless-analysis-post-report.html");
      const htmlStr = typeof html === "string" ? html : JSON.stringify(html);
      let thumb = "#3a4152";
      let thumbHover = "#4a5266";
      try {
        const styles = getComputedStyle(document.documentElement);
        const t = styles.getPropertyValue("--scrollbar-thumb").trim();
        const th = styles.getPropertyValue("--scrollbar-thumb-hover").trim();
        if (t) thumb = t;
        if (th) thumbHover = th;
      } catch {
        // ignore, fall back to dark defaults
      }
      // The report's background and scrollbar are driven by the report's own theme
      // (data-theme → CSS variables); here we only inject the app's current theme as the
      // initial data-theme (following the page theme) and don't force html/body background
      // or color-scheme, or a fixed injected color would override it on internal theme switches.
      const appliedTheme =
        document.documentElement.getAttribute("data-theme") === "light"
          ? "light"
          : "dark";
      const headInject = `<style>
html, body { scrollbar-width: thin; scrollbar-color: var(--sb-thumb, ${thumb}) var(--sb-track, #1e2129); }
::-webkit-scrollbar { width: 10px; height: 10px; background: var(--sb-track, #1e2129); }
::-webkit-scrollbar-track { background: var(--sb-track, #1e2129); }
::-webkit-scrollbar-thumb { background: var(--sb-thumb, ${thumb}); border-radius: 5px; border: 2px solid var(--sb-track, #1e2129); }
::-webkit-scrollbar-thumb:hover { background: var(--sb-thumb-hover, ${thumbHover}); }
::-webkit-scrollbar-corner { background: var(--sb-track, #1e2129); }
</style>
<script>document.documentElement.setAttribute("data-theme","${appliedTheme}");document.documentElement.setAttribute("data-theme-host","1");<\/script>`;
      const finalHtml = /<\/head>/i.test(htmlStr)
        ? htmlStr.replace(/<\/head>/i, `${headInject}</head>`)
        : headInject + htmlStr;
      setReportHtml(finalHtml);
      setReportOpen(true);
    } catch (e) {
      toast?.(t("report.notGenerated", { message: e.message }), "err");
    } finally {
      setReportLoading(false);
    }
  }

  async function handleDownloadReport() {
    try {
      const html = reportRaw || await api.getArtifact(project, "stateless-analysis-post-report.html");
      const htmlStr = typeof html === "string" ? html : JSON.stringify(html);
      const blob = new Blob([htmlStr], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "stateless-analysis-post-report.html";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e) {
      toast?.(t("report.notGenerated", { message: e.message }), "err");
    }
  }

  if (loading) return <div className="pw-detail-body"><div className="pw-empty">{t("common.loading")}</div></div>;
  if (err) return <div className="pw-detail-body"><div className="pw-empty pw-err">{err}</div></div>;
  if (!afterData) return <div className="pw-detail-body"><div className="pw-empty">{t("analysis.noData")}</div></div>;

  return (
    <div className="pw-detail-body">
      <div className="pw-metrics">
        <div className="pw-metric">
          <span className="pw-metric-value">
            {beforeScore != null ? (
              <span className={scoreClass(beforeScore)}>{beforeScore}</span>
            ) : (
              "-"
            )}
            {afterScore != null && (
              <>
                <span className="pw-score-arrow"> → </span>
                <span className={scoreClass(afterScore)}>{afterScore}</span>
              </>
            )}
          </span>
          <span className="pw-metric-label">{t("analysis.statelessScore")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value">
            {beforeItems.length}
            {afterItems.length ? ` → ${afterItems.length}` : ""}
          </span>
          <span className="pw-metric-label">{t("analysis.findings")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-passed">{diff.resolved.length}</span>
          <span className="pw-metric-label">{t("refactor.refactored")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-passed">{diff.remaining.length}</span>
          <span className="pw-metric-label">{t("refactor.keptItems")}</span>
        </div>
        <div className="pw-metric">
          <span className="pw-metric-value pw-risk-med">{diff.newRisks.length}</span>
          <span className="pw-metric-label">{t("refactor.addedItems")}</span>
        </div>
        <div className="pw-metric pw-metric-report">
          <span className="pw-metric-value">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <line x1="10" y1="9" x2="8" y2="9" />
            </svg>
            {t("analysis.htmlReport")}
          </span>
          <div className="pw-metric-report-actions">
            <button className="tiny primary" onClick={handleOpenReport} disabled={reportLoading}>
              {reportLoading ? t("common.loading") : t("common.view")}
            </button>
            <button className="tiny" onClick={handleDownloadReport}>{t("common.download")}</button>
          </div>
        </div>
      </div>

      <div className="pw-section">
        <div className="pw-section-title">{t("refactor.beforeAfter")}</div>
        {diffStats && (
          <>
            <div
              className="pw-diff-stats"
              onClick={() => setStatsOpen(!statsOpen)}
              title={statsOpen ? t("diff.clickViewChangedFilesExpanded") : t("diff.clickViewChangedFiles")}
              style={{ display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: "var(--muted)", cursor: "pointer", userSelect: "none" }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <span className="pw-caret" style={{ display: "inline-block", transition: "transform .15s", transform: statsOpen ? "rotate(90deg)" : "none" }}>▸</span>
                {t("diff.filesColon")}
                <span style={{ color: "var(--success)" }}>+{diffSrcStats.files.added} {t("diff.added")}</span>
                <span> · {diffSrcStats.files.modified} {t("diff.modified")}</span>
                {diffSrcStats.files.deleted > 0 && (
                  <span style={{ color: "var(--danger)" }}> · {diffSrcStats.files.deleted} {t("common.delete")}</span>
                )}
                <span style={{ opacity: 0.7 }}>
                  {diffStats.files.deleted > 0
                    ? t("diff.totalBreakdown", {
                        added: diffStats.files.added,
                        modified: diffStats.files.modified,
                        deleted: diffStats.files.deleted,
                      })
                    : t("diff.totalBreakdownNoDeleted", {
                        added: diffStats.files.added,
                        modified: diffStats.files.modified,
                      })}
                </span>
              </span>
              <span>
                {t("diff.lineCountColon")}
                <span style={{ color: "var(--success)" }}>+{diffSrcStats.lines.added}</span>
                <span style={{ color: "var(--danger)" }}> −{diffSrcStats.lines.deleted}</span>
                <span style={{ opacity: 0.7 }}>{t("diff.totalNetParenthesized", { added: diffStats.lines.added, deleted: diffStats.lines.deleted })}</span>
              </span>
            </div>
            {statsOpen && (
              <div className="pw-table-wrap" style={{ marginBottom: 12 }}>
                <table className="pw-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ whiteSpace: "nowrap", width: "1%" }}>{t("common.status")}</th>
                      <th style={{ whiteSpace: "nowrap", width: "1%" }}>{t("diff.type")}</th>
                      <th>{t("common.file")}</th>
                      <th style={{ whiteSpace: "nowrap", width: "1%" }}>{t("diff.lineChanges")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...(diffStats.perFile || [])]
                      .sort((a, b) => (a.type === "test" ? 1 : 0) - (b.type === "test" ? 1 : 0))
                      .map((f) => {
                      const isOpen = statsFile === f.path;
                      return (
                        <Fragment key={f.path}>
                          <tr>
                            <td style={{ whiteSpace: "nowrap" }}>
                              <span className={`pw-chip pw-chip-${f.status === "A" ? "add" : f.status === "D" ? "del" : "mod"}`}>
                                {f.status === "A" ? t("diff.added") : f.status === "D" ? t("common.delete") : t("diff.modified")}
                              </span>
                            </td>
                            <td style={{ whiteSpace: "nowrap" }}>
                              <span className={`pw-chip pw-chip-${f.type === "test" ? "dim" : "null"}`}>
                                {f.type === "test" ? t("test.label") : t("nav.source")}
                              </span>
                            </td>
                            <td>
                              <FileChip
                                file={f.path}
                                onClick={() => setStatsFile(isOpen ? null : f.path)}
                                title={isOpen ? t("diff.clickViewSourceExpanded") : t("diff.clickViewSource")}
                                isOpen={isOpen}
                              />
                            </td>
                            <td style={{ whiteSpace: "nowrap" }}>
                              {f.added > 0 && <span style={{ color: "var(--success)" }}>+{f.added}</span>}
                              {f.deleted > 0 && <span style={{ color: "var(--danger)" }}> −{f.deleted}</span>}
                              {!f.added && !f.deleted && <span style={{ opacity: 0.6 }}>0</span>}
                            </td>
                          </tr>
                          {isOpen && (
                            <tr>
                              <td colSpan={4} className="pw-row-detail">
                                <DiffPeekBody project={project} file={f.path} />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        <div className="pw-table-wrap">
          <table className="pw-table">
            <thead>
              <tr>
                <th style={{ width: "30%" }}>{t("refactor.decisionItems")}</th>
                <th>{t("refactor.before")}</th>
                <th>{t("refactor.after")}</th>
                <th>{t("refactor.change")}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(VERDICT_LABELS).map(([key, label]) => {
                const before = beforeCounts[key];
                const after = afterCounts[key];
                const delta = after - before;
                return (
                  <tr key={key}>
                    <td>{t(label)}</td>
                    <td>{before}</td>
                    <td>{after}</td>
                    <td style={{ color: delta < 0 ? "var(--success)" : delta > 0 ? "var(--danger)" : "inherit" }}>
                      {delta > 0 ? `+${delta}` : delta}
                    </td>
                  </tr>
                );
              })}
              <tr className="pw-table-total">
                <td><strong>{t("diff.total")}</strong></td>
                <td><strong>{beforeItems.length}</strong></td>
                <td><strong>{afterItems.length}</strong></td>
                {(() => {
                  const delta = afterItems.length - beforeItems.length;
                  return (
                    <td style={{ color: delta < 0 ? "var(--success)" : delta > 0 ? "var(--danger)" : "inherit" }}>
                      <strong>{delta > 0 ? `+${delta}` : delta}</strong>
                    </td>
                  );
                })()}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <ItemList title={t("refactor.refactoredItems")} items={diff.resolved} project={project} />
      <ItemList title={t("refactor.keptItems")} items={diff.remaining} project={project} />
      <ItemList title={t("refactor.addedItems")} items={diff.newRisks} project={project} />

      {reportOpen && (
        <div className="pw-report-backdrop" onClick={() => setReportOpen(false)}>
          <div
            className="pw-report-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pw-report-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pw-report-header">
              <span id="pw-report-title">{t("analysis.postRefactorTitle")}</span>
              <button
                className="pw-report-close"
                onClick={() => setReportOpen(false)}
                aria-label={t("common.close")}
                title={t("common.close")}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  focusable="false"
                >
                  <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
                  <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
                </svg>
              </button>
            </div>
            <iframe
              className="pw-report-iframe"
              srcDoc={reportHtml}
              sandbox="allow-scripts allow-same-origin"
              title={t("analysis.postRefactorTitle")}
            />
          </div>
        </div>
      )}
    </div>
  );
}