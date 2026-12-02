import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";

export default function HeterogeneityAnalysis({ project, type, stage }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!project || !type) return;
    let dead = false;
    (async () => {
      try {
        const artifacts = await api.getStageArtifacts(project, type, stage?.key || "analysis");
        if (dead) return;
        const d = artifacts["heterogeneity-analysis-data.json"];
        if (d != null) {
          const obj = typeof d === "string" ? JSON.parse(d) : d;
          setData(obj);
        } else {
          setData(null);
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
  if (!data) return <div className="pw-detail-body"><div className="pw-empty">{t("het.noData")}</div></div>;

  const items = data.items || [];
  return (
    <div className="pw-detail-body">
      <div className="pw-metrics">
        <div className="pw-metric"><span className="pw-metric-value">{items.length}</span><span className="pw-metric-label">{t("analysis.findings")}</span></div>
      </div>
      <div className="pw-section">
        <div className="pw-section-title">{t("het.refactorItems")}</div>
        {items.length === 0 ? (
          <div className="pw-empty">{t("het.noModules")}</div>
        ) : (
          <div className="pw-table-wrap">
            <table className="pw-table">
              <thead>
                <tr><th>ID</th><th>{t("common.description")}</th><th>{t("review.location")}</th><th>{t("review.priority")}</th></tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={it.id}>
                    <td className="pw-mono">{it.id}</td>
                    <td>{it.description || it.what || "-"}</td>
                    <td className="pw-mono">{it.where?.file || "-"}</td>
                    <td>{it.priority || it.risk_level || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}