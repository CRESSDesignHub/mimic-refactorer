import React, { useEffect, useState, useCallback } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import ReviewEditor from "../../ReviewEditor.jsx";

// Map a stateless score to a display color (four tiers: red/yellow/blue/green, matching the HTML report scorecard)
function scoreClass(score) {
  if (score == null) return "";
  if (score >= 90) return "pw-score-excellent";
  if (score >= 70) return "pw-score-good";
  if (score >= 55) return "pw-score-warning";
  return "pw-score-danger";
}

// "base + refactor-introduced" metric value: the delta (refactor-introduced) part is shown in orange as +N
function MetricValue({ base, delta }) {
  return (
    <span className="pw-metric-value">
      {base}
      {delta > 0 && <span className="pw-metric-delta">+{delta}</span>}
    </span>
  );
}

export default function StatelessAnalysis({
  project,
  type,
  stage,
  toast,
  onCompleteReview,
  registerSave,
  controlsLocked,
}) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [reportOpen, setReportOpen] = useState(false);
  const [reportHtml, setReportHtml] = useState("");
  const [reportRaw, setReportRaw] = useState("");
  const [reportLoading, setReportLoading] = useState(false);
  const [reviewProgress, setReviewProgress] = useState({ total: 0, reviewed: 0 });
  const status = stage?.status || "";
  const waitingReview = status === "waiting_review";
  // The review list shares the lock with the pipeline control buttons: when the
  // start/stop/retry controls are disabled (agent busy / offline / op in flight),
  // the review panel is frozen too, even while waiting for review.
  const reviewLocked = !waitingReview || !!controlsLocked;

  useEffect(() => {
    if (!project || !type) return;
    let dead = false;
    (async () => {
      try {
        const artifacts = await api.getStageArtifacts(project, type, stage?.key || "analysis");
        if (dead) return;
        const raw = artifacts["stateless-analysis-data.json"];
        if (raw != null) {
          const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
          setData(obj);
        } else {
          setData(null);
        }
        const report = artifacts["stateless-analysis-report.html"];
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

  useEffect(() => {
    if (!reportOpen) return;
    const handler = (e) => { if (e.key === "Escape") setReportOpen(false); };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [reportOpen]);

  const handleOpenReport = async () => {
    setReportLoading(true);
    try {
      const html = reportRaw || await api.getArtifact(project, "stateless-analysis-report.html");
      const htmlStr = typeof html === "string" ? html : JSON.stringify(html);
      let thumb = "#3a4152";
      let thumbHover = "#4a5266";
      try {
        const styles = getComputedStyle(document.documentElement);
        const cssThumb = styles.getPropertyValue("--scrollbar-thumb").trim();
        const cssThumbHover = styles.getPropertyValue("--scrollbar-thumb-hover").trim();
        if (cssThumb) thumb = cssThumb;
        if (cssThumbHover) thumbHover = cssThumbHover;
      } catch {
        // ignore, fall back to dark defaults
      }
      // The report's background and scrollbar follow its own theme (data-theme → CSS
      // variables); we only inject the app's current theme as the initial data-theme and
      // no longer force the html/body background or color-scheme, otherwise the fixed
      // color would leave the background white when the report switches to dark on a light page.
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
      let finalHtml;
      if (/<\/head>/i.test(htmlStr)) {
        finalHtml = htmlStr.replace(/<\/head>/i, `${headInject}</head>`);
      } else {
        finalHtml = headInject + htmlStr;
      }
      setReportHtml(finalHtml);
      setReportOpen(true);
    } catch (e) {
      toast?.(t("report.notGenerated", { message: e.message }), "err");
    } finally {
      setReportLoading(false);
    }
  };

  const handleDownloadReport = async () => {
    try {
      const html = reportRaw || await api.getArtifact(project, "stateless-analysis-report.html");
      const htmlStr = typeof html === "string" ? html : JSON.stringify(html);
      const blob = new Blob([htmlStr], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "stateless-analysis-report.html";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e) {
      toast?.(t("report.notGenerated", { message: e.message }), "err");
    }
  };

  const handleDataChange = useCallback((parsed) => {
    if (!parsed) return;
    // New items (is_delta=true) are excluded from the stage-one review checklist and from the review progress
    const items = (parsed.items || []).filter((it) => !it.is_delta);
    const total = items.length;
    const reviewed = items.filter((it) => it.reviewed).length;
    setReviewProgress({ total, reviewed });
  }, []);

  if (loading) return <div className="pw-detail-body"><div className="pw-empty">{t("common.loading")}</div></div>;
  if (err) return <div className="pw-detail-body"><div className="pw-empty pw-err">{err}</div></div>;
  if (!data) return <div className="pw-detail-body"><div className="pw-empty">{t("analysis.noData")}</div></div>;

  // Top metrics show "base + refactor-introduced": non-delta items form the base, delta items
  // append in orange as +N; review progress counts only non-delta items (deltas were already marked reviewed).
  const items = data.items || [];
  const risks = { high: 0, medium: 0, low: 0 };
  let keepCount = 0;
  let refactorCount = 0;
  let deltaKeepCount = 0;
  let deltaRefactorCount = 0;
  for (const it of items) {
    const rl = it.risk_level;
    if (rl === "high") risks.high++;
    else if (rl === "medium") risks.medium++;
    else if (rl === "low") risks.low++;
    if (it.is_delta) {
      if (it.verdict === "keep") deltaKeepCount++;
      else deltaRefactorCount++;
    } else {
      if (it.verdict === "keep") keepCount++;
      else refactorCount++;
    }
  }
  const deltaTotal = deltaKeepCount + deltaRefactorCount;

  const statelessScore = data?.project?.stateless_score;
  // Partial review is allowed: at least one item must be reviewed to submit.
  // Unreviewed items stay unreviewed and are ignored by the refactor scope.
  const canComplete = waitingReview && reviewProgress.reviewed > 0;
  const reviewDisabled = !canComplete || reviewLocked;
  const reviewDisabledTitle = reviewLocked
    ? controlsLocked
      ? t("review.unavailable")
      : t("review.locked")
    : canComplete
    ? ""
    : t("review.checkAtLeastOne");

  return (
    <div className="pw-detail-body pw-analysis-detail">
      <div className="pw-metrics">
        <div className="pw-metric">
          <span className={`pw-metric-value ${scoreClass(statelessScore)}`}>
            {statelessScore != null ? statelessScore : "-"}
          </span>
          <span className="pw-metric-label">{t("analysis.statelessScore")}</span>
        </div>
        <div className="pw-metric">
          <MetricValue base={items.length - deltaTotal} delta={deltaTotal} />
          <span className="pw-metric-label">{t("analysis.findings")}</span>
        </div>
        <div className="pw-metric">
          <MetricValue base={refactorCount} delta={deltaRefactorCount} />
          <span className="pw-metric-label">{t("refactor.toRefactor")}</span>
        </div>
        <div className="pw-metric">
          <MetricValue base={keepCount} delta={deltaKeepCount} />
          <span className="pw-metric-label">{t("refactor.keptItems")}</span>
        </div>
        <div className="pw-metric"><span className="pw-metric-value pw-risk-high">{risks.high}</span><span className="pw-metric-label">{t("risk.highLabel")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value pw-risk-med">{risks.medium}</span><span className="pw-metric-label">{t("risk.mediumLabel")}</span></div>
        <div className="pw-metric"><span className="pw-metric-value pw-risk-low">{risks.low}</span><span className="pw-metric-label">{t("risk.lowLabel")}</span></div>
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
              {t("common.view")}
            </button>
            <button className="tiny" onClick={handleDownloadReport}>
              {t("common.download")}
            </button>
          </div>
        </div>
      </div>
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
              <span id="pw-report-title">{t("analysis.reportTitle")}</span>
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
              title={t("analysis.reportTitle")}
            />
          </div>
        </div>
      )}

      <div className="pw-review-section">
        <div className="pw-review-editor">
          <ReviewEditor
            project={project}
            toast={toast}
            initialData={data}
            onDataChange={handleDataChange}
            registerSave={registerSave}
            progress={reviewProgress}
            reviewLocked={reviewLocked}
            reviewAction={{
              label: waitingReview ? t("review.completeAndContinue") : t("review.reviewed"),
              disabled: reviewDisabled,
              title: reviewDisabledTitle,
              onClick: onCompleteReview,
            }}
          />
        </div>
      </div>
    </div>
  );
}