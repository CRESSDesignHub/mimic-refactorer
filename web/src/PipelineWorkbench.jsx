import React, { useEffect, useRef, useState, useCallback, useReducer } from "react";
import { useI18n } from "./i18n";
import { api } from "./api";
import {
  getPipelineType,
  listPipelineTypes as listRegisteredTypes,
  DEFAULT_TYPE,
  getStageDetailComponent,
} from "./pipelineRegistry.js";
import {
  STATUS_LABELS,
  STATUS_CLASSES,
  isRunningStatus,
  formatDuration,
  formatDurationPrecise,
  formatTime,
} from "./Utils.jsx";

function runningStatuses() {
  return new Set(["running", "rolling_back", "retrying"]);
}

function StatusBadge({ status }) {
  const { t } = useI18n();
  const cls = STATUS_CLASSES[status] || "";
  return (
    <span className={`pw-badge ${cls}`}>
      {t(STATUS_LABELS[status] || status || "common.unknown")}
    </span>
  );
}

function StageDetail({ type, stage, stages, project, toast, onCompleteReview, registerSave, controlsLocked }) {
  const { t } = useI18n();
  if (!stage) return null;
  const key = stage.key || stage;
  const stageState = stages?.[key] || {};
  const stageWithStatus = { ...stage, status: stageState.status, artifactMtime: stageState.artifactMtime };
  const DetailComponent = getStageDetailComponent(type, key);
  if (!DetailComponent) {
    return <div className="pw-detail-body"><div className="pw-empty">{t("pipeline.unknownStage")}</div></div>;
  }
  return (
    <DetailComponent
      type={type}
      project={project}
      stage={stageWithStatus}
      stages={stages}
      toast={toast}
      onCompleteReview={onCompleteReview}
      registerSave={registerSave}
      controlsLocked={controlsLocked}
    />
  );
}

// Per-project pipeline UI state is persisted as a single JSON blob under
// `pipeline_<project>` (selected type + selected stage per type), instead of
// one localStorage entry per field, so a project never leaves a pile of
// scattered keys behind. Legacy `pipeline-selected-*` keys are folded in
// once and then dropped.
function pipelineKey(project) {
  return project ? `pipeline_${project}` : null;
}

function readPipelineState(project) {
  try {
    const key = pipelineKey(project);
    if (!key) return {};
    let raw = localStorage.getItem(key);
    // One-time migration from the legacy per-field keys. This must run not only
    // when this project's blob is still missing — App may already have created
    // the blob while folding in the project's agent binding — but whenever the
    // legacy type key survives, so type/stage selections are never dropped.
    if (localStorage.getItem(`pipeline-selected-type-${project}`) !== null) {
      const parsed = raw ? JSON.parse(raw) : null;
      const state = parsed && typeof parsed === "object" ? parsed : {};
      const typeRaw = localStorage.getItem(`pipeline-selected-type-${project}`);
      if (typeRaw !== null) {
        state.type = typeRaw;
        localStorage.removeItem(`pipeline-selected-type-${project}`);
      }
      const stagePrefix = `pipeline-selected-stage-${project}-`;
      const stages = state.stages || (state.stages = {});
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(stagePrefix)) {
          stages[k.slice(stagePrefix.length)] = localStorage.getItem(k);
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, JSON.stringify(state));
      raw = localStorage.getItem(key);
    }
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // ignore storage errors
    return {};
  }
}

// Read-modify-write updater so every field write preserves the others.
function writePipelineState(project, update) {
  try {
    const key = pipelineKey(project);
    if (!key) return;
    const next =
      typeof update === "function"
        ? update(readPipelineState(project))
        : { ...readPipelineState(project), ...(update || {}) };
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function readSelectedType(project) {
  const v = readPipelineState(project).type;
  if (v && listRegisteredTypes().some((t) => t.id === v)) return v;
  return DEFAULT_TYPE;
}

function writeSelectedType(project, type) {
  writePipelineState(project, (s) => {
    if (type) s.type = type;
    else delete s.type;
    return s;
  });
}

function readSelectedStage(project, type) {
  const { stages } = readPipelineState(project);
  if (!stages || !type) return null;
  const v = stages[type];
  const meta = getPipelineType(type);
  if (v && meta.stages.some((s) => s.key === v)) return v;
  return null;
}

function writeSelectedStage(project, type, stageKey) {
  writePipelineState(project, (s) => {
    if (!type) return s;
    const stages = s.stages || (s.stages = {});
    if (stageKey) stages[type] = stageKey;
    else delete stages[type];
    return s;
  });
}

export default function PipelineWorkbench({ project, toast, onOpenShell, agent, agentStatus, startingNonce, ensureAgentConnected }) {
  const { t } = useI18n();
  const [pipeline, setPipeline] = useState(null);
  const [availableTypes, setAvailableTypes] = useState(() => listRegisteredTypes());
  const [selectedType, setSelectedType] = useState(() => readSelectedType(project));
  const [selectedStage, setSelectedStage] = useState(() => readSelectedStage(project, selectedType));
  const [actionLoading, setActionLoading] = useState(false);
  const [fetchErr, setFetchErr] = useState("");
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [retryConfirm, setRetryConfirm] = useState({ open: false, stageKey: null, stageLabel: "" });
  const [, tickDuration] = useReducer((n) => n + 1, 0);
  const pollTimerRef = useRef(null);
  const saveReviewRef = useRef(null);
  const durationTimerRef = useRef(null);
  // Lockout window after start/stop to avoid rapid successive clicks.
  const lockoutUntilRef = useRef(0);
  // Track the previous agent connection status to detect the edge of "started/reconnected/reset".
  const prevAgentStatusRef = useRef(agentStatus);
  // Track the previous agent to detect an "agent switch" (don't auto-pause on switch).
  const prevAgentRef = useRef(agent);
  // Prevent repeated auto-pause after each reconnect.
  const autoPauseFiredRef = useRef(false);
  // Auto-jump: remember which stages were running on the last poll so we can detect when a stage just started executing.
  const prevRunningStagesRef = useRef(null);
  // Whether the current selectedStage change came from auto-jump (as opposed to the user clicking a stage card).
  const autoJumpRef = useRef(false);
  const detailRef = useRef(null);

  const typeMeta = getPipelineType(selectedType);
  const stages = typeMeta.stages;

  // Normalize pipeline state (compatible with {pipeline: state} or direct state)
  const rawState = pipeline && pipeline.pipeline ? pipeline.pipeline : pipeline;
  const stagesState = rawState?.stages || {};
  const completedCount = stages.filter((s) => stagesState[s.key]?.status === "passed").length;
  const anyRunning = stages.some((s) => isRunningStatus(stagesState[s.key]?.status));
  const anyWaitingReview = stages.some((s) => stagesState[s.key]?.status === "waiting_review");
  const anyFailed = stages.some((s) =>
    ["failed", "blocked"].includes(stagesState[s.key]?.status)
  );
  const isPaused = !!rawState?.paused;
  const isStopped = !!rawState?.stopped;
  // Pipeline control buttons are disabled while the agent is not connected (offline/connecting/unavailable).
  const agentOffline = agentStatus !== "connected";
  const [agentBusy, setAgentBusy] = useState(false);
  const busySinceRef = useRef(0);
  const busyTimerRef = useRef(null);
  // Minimum lock duration: TUI-style agents (opencode) start slowly, so give 10s; others 5s.
  const busyLockMs =
    agent === "opencode" ? 10000 : 5000;
  // Whether this is the first connection (attach after page refresh), letting auto-pause skip the initial attach.
  const initialAttachRef = useRef(true);
  // Remember the previous startingNonce and only lock when it actually increments (a
  // new start command ran), so switching agents doesn't retrigger the lock via effect re-runs.
  const prevStartNonceRef = useRef(startingNonce);
  // Only disable the button when the server truly executes the agent start command
  // (new session, startingNonce incremented), lasting busyLockMs. Page-refresh attach
  // or switching to an already-running agent never changes startingNonce, so no lock.
  useEffect(() => {
    const prev = prevStartNonceRef.current;
    prevStartNonceRef.current = startingNonce;
    if (startingNonce === prev || !startingNonce) return;
    busySinceRef.current = Date.now();
    setAgentBusy(true);
    clearTimeout(busyTimerRef.current);
    busyTimerRef.current = setTimeout(() => {
      busySinceRef.current = 0;
      setAgentBusy(false);
    }, busyLockMs);
    return () => clearTimeout(busyTimerRef.current);
  }, [startingNonce]);
  const isAutoAdvance = rawState?.autoAdvance !== false;
  const isAutoReview = rawState?.autoReview !== false;
  const allPassed = completedCount === stages.length;
  // The skill records the review mode at first launch and fixes it afterwards
  // (SKILL.md: "review mode is recorded at first launch and fixed afterwards"),
  // so the toggle is only
  // meaningful while the pipeline has not started yet. Stopping resets all stages to
  // pending and deletes the skill status file, so the next run is a fresh start and
  // the toggle becomes changeable again — hence isStopped is excluded here.
  const pipelineStarted =
    anyRunning || anyWaitingReview || anyFailed || isPaused || completedCount > 0;

  // Determine polling interval. Stop polling when the pipeline is paused,
  // stopped, or fully green (all stages passed). In those states nothing can
  // change on its own — the server reconcile has no stage left to advance —
  // so a heartbeat buys nothing. Manual actions (run/rerun/reset) and tab
  // visibility changes still refresh via their own fetches.
  const pollInterval =
    isPaused || isStopped || allPassed
      ? null
      : anyRunning || anyWaitingReview
      ? 2000
      : 5000;

  const fetchPipeline = useCallback(async () => {
    if (!project) return;
    try {
      const data = await api.getPipeline(project, selectedType, agent);
      setPipeline(data);
      setFetchErr("");
    } catch (e) {
      setFetchErr(e.message);
    }
  }, [project, selectedType, agent]);

  // Load available types once per project
  useEffect(() => {
    if (!project) return;
    let dead = false;
    api.listPipelineTypes(project).then((types) => {
      if (dead) return;
      // The server reports which transformation types are available. Display
      // labels come from this registry's i18n keys (matched by id) so the
      // dropdown translates correctly; server-provided labels are kept as a
      // fallback for types the local registry doesn't know about.
      setAvailableTypes(
        types.map((type) => {
          const reg = getPipelineType(type.id);
          return reg ? { ...type, label: reg.label } : type;
        })
      );
    }).catch(() => {
      // fall back to registry defaults
    });
    return () => { dead = true; };
  }, [project]);

  // Initialize selected type/stage when project changes
  useEffect(() => {
    if (!project) return;
    const type = readSelectedType(project);
    setSelectedType(type);
    setSelectedStage(readSelectedStage(project, type));
  }, [project]);

  // Polling effect
  useEffect(() => {
    if (!project) {
      setPipeline(null);
      setSelectedStage(null);
      setFetchErr("");
      return;
    }
    fetchPipeline();
    if (!pollInterval) return;
    const tick = () => {
      fetchPipeline();
    };
    pollTimerRef.current = setInterval(tick, pollInterval);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [project, fetchPipeline, pollInterval]);

  // Refresh once when the tab becomes visible again so the UI catches up with
  // any changes made in another tab or terminal while this tab was hidden.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden && project) {
        fetchPipeline();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [project, fetchPipeline]);

  // Persist selected type
  useEffect(() => {
    writeSelectedType(project, selectedType);
  }, [project, selectedType]);

  // Persist selected stage
  useEffect(() => {
    writeSelectedStage(project, selectedType, selectedStage);
  }, [project, selectedType, selectedStage]);

  // When type changes, re-read selected stage for that type and refresh pipeline
  useEffect(() => {
    if (!project) return;
    setSelectedStage(readSelectedStage(project, selectedType));
    fetchPipeline();
  }, [selectedType]);

  // Auto-jump: when a stage starts executing (enters running/rolling_back/retrying),
  // switch to that stage's detail view. The first pass only records, never jumps.
  useEffect(() => {
    if (!project || !rawState) return;
    const running = new Set(
      typeMeta.stages
        .filter((s) => isRunningStatus(stagesState[s.key]?.status))
        .map((s) => s.key)
    );
    const prev = prevRunningStagesRef.current;
    if (prev) {
      for (const key of running) {
        if (!prev.has(key)) {
          autoJumpRef.current = true;
          setSelectedStage(key);
          break;
        }
      }
    }
    prevRunningStagesRef.current = running;
  }, [pipeline, selectedType, project, rawState]);

  // After auto-jump, scroll the detail into view (manual clicks on stage cards don't scroll).
  useEffect(() => {
    if (!autoJumpRef.current) return;
    autoJumpRef.current = false;
    if (detailRef.current) {
      detailRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [selectedStage]);

  // Live duration timer
  useEffect(() => {
    if (durationTimerRef.current) {
      clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
    const runningOrFinished = anyRunning || completedCount === stages.length || isStopped || isPaused;
    if (!runningOrFinished) return;
    durationTimerRef.current = setInterval(() => {
      tickDuration();
    }, 1000);
    return () => {
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
        durationTimerRef.current = null;
      }
    };
  }, [anyRunning, completedCount, stages.length, isStopped, isPaused]);

  // After agent start/reconnect/reset completes (non-connected → connected), if the
  // pipeline was running, auto-pause it so an interrupted session doesn't get stuck.
  useEffect(() => {
    const prev = prevAgentStatusRef.current;
    prevAgentStatusRef.current = agentStatus;
    if (prev === "connected" || agentStatus !== "connected") return;
    // The first connection after a page refresh only attaches to an existing session, not a reconnect; don't auto-pause.
    if (initialAttachRef.current) {
      initialAttachRef.current = false;
      return;
    }
    if (autoPauseFiredRef.current) return;
    if (!project || !anyRunning || isPaused || isStopped) return;
    // This connection is due to an "agent switch" (agent changed), not a reconnect; don't auto-pause.
    if (agent !== prevAgentRef.current) {
      prevAgentRef.current = agent;
      return;
    }
    autoPauseFiredRef.current = true;
    // silent: the agent just reconnected and the session is brand-new, so no interrupt
    // signal is needed; sending one would break the new session and block prompt resends.
    api
      .pausePipeline(project, selectedType, agent, { silent: true })
      .then((data) => setPipeline(data))
      .catch(() => {})
      .finally(() => setTimeout(() => (autoPauseFiredRef.current = false), 1500));
  }, [agentStatus]);

  // Manual refresh after operations
  const refreshWithDelay = useCallback(async () => {
    await new Promise((r) => setTimeout(r, 300));
    await fetchPipeline();
  }, [fetchPipeline]);

  const isLockedOut = () => Date.now() < lockoutUntilRef.current;

  // Pipeline-level operations
  const handleRunPipeline = async () => {
    if (!project || actionLoading || isLockedOut()) return;
    if (allPassed) {
      toast(t("pipeline.completed"));
      return;
    }
    const reviewStages = stages.filter((s) => stagesState[s.key]?.status === "waiting_review");
    if (reviewStages.length > 0) {
      toast(t("review.pleaseReviewList", { list: reviewStages.map((s) => t(s.label)).join(", ") }));
      return;
    }
    const typeMeta = getPipelineType(selectedType);
    if (typeMeta?.enabled === false) {
      toast(t("pipeline.notEnabledMsg", { label: t(typeMeta.label) }), "warn");
      return;
    }
    setActionLoading(true);
    try {
      // Ensure the Agent WS is actually alive before dispatching — otherwise a
      // dead connection swallows the prompt into a session nobody is watching
      // (looks like "start did nothing" until a refresh replays the buffer).
      // Reconnect first when needed; abort with a clear toast if that fails.
      if (typeof ensureAgentConnected === "function") {
        const ok = await ensureAgentConnected();
        if (!ok) {
          toast(t("agent.connUnavailableRetry"), "err");
          return;
        }
      }
      const data = await api.runPipeline(project, selectedType, agent);
      setPipeline(data);
      toast(t("pipeline.startedResumed"));
      lockoutUntilRef.current = Date.now() + 3000;
    } catch (e) {
      toast(t("pipeline.startFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  const handlePause = async () => {
    if (!project || actionLoading || isLockedOut()) return;
    setActionLoading(true);
    try {
      const data = await api.pausePipeline(project, selectedType, agent);
      setPipeline(data);
      toast(t("pipeline.pausedDone"));
    } catch (e) {
      toast(t("pipeline.pauseFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  const handleResume = async () => {
    if (!project || actionLoading) return;
    setActionLoading(true);
    try {
      const data = await api.resumePipeline(project, selectedType, agent);
      setPipeline(data);
      toast(t("pipeline.resumedDone"));
    } catch (e) {
      toast(t("pipeline.resumeFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  const handleStop = async () => {
    if (!project || actionLoading || isLockedOut()) return;
    setActionLoading(true);
    try {
      const data = allPassed
        ? await api.resetPipeline(project, selectedType, agent)
        : await api.stopPipeline(project, selectedType, agent);
      setPipeline(data);
      toast(allPassed ? t("pipeline.resetDone") : t("pipeline.stoppedDone"));
      lockoutUntilRef.current = Date.now() + 3000;
    } catch (e) {
      toast(allPassed ? t("pipeline.resetFailed", { msg: e.message }) : t("pipeline.stopFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  const handleToggleAutoReview = async () => {
    if (!project || actionLoading) return;
    setActionLoading(true);
    try {
      const newVal = !isAutoReview;
      const data = await api.setAutoReview(project, selectedType, newVal, agent);
      setPipeline(data);
      toast(newVal ? t("pipeline.autoReviewOn") : t("pipeline.autoReviewOff"));
    } catch (e) {
      toast(t("pipeline.autoReviewSetFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  // Stage-level operation
  const handleRunStage = async (stageKey) => {
    if (!project || actionLoading) return;
    const typeMeta = getPipelineType(selectedType);
    if (typeMeta?.enabled === false) {
      toast(t("pipeline.notEnabledMsg", { label: t(typeMeta.label) }), "warn");
      return;
    }
    setActionLoading(true);
    try {
      const data = await api.runStage(project, stageKey, selectedType, agent);
      setPipeline(data);
      toast(t("pipeline.stageStarted", { key: stageKey }));
    } catch (e) {
      toast(t("test.runFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  // Review complete
  const handleCompleteReview = async () => {
    if (!project || actionLoading) return;
    if (!saveReviewRef.current) {
      toast(t("review.loadDataFirst"), "err");
      return;
    }
    setActionLoading(true);
    try {
      const result = await saveReviewRef.current();
      if (!result) {
        toast(t("review.saveDataFailed"), "err");
        return;
      }
      // Only checked items count as reviewed; unchecked items stay unreviewed
      // and are ignored by the refactor scope (skill's partial-review semantics).
      const items = (result.items || [])
        .filter((it) => it.reviewed === true)
        .map((it) => ({
          id: it.id,
          reviewed: true,
          decision: it.verdict,
          verdict: it.verdict,
          note: it.note || "",
        }));

      const reviewStage =
        stages.find((s) => stagesState[s.key]?.status === "waiting_review")?.key ||
        stages[0]?.key;
      const data = await api.completeStageReview(project, selectedType, reviewStage, { items }, agent);
      setPipeline(data);
      toast(t("review.completedContinue"));
    } catch (e) {
      toast(t("review.submitFailed", { msg: e.message }), "err");
    } finally {
      setActionLoading(false);
    }
  };

  // The review panel shares the same lock as the pipeline control buttons (start /
  // stop / retry): when those are disabled the review list is frozen too, even for
  // a stage currently waiting for review.
  const controlsLocked = actionLoading || isLockedOut() || agentBusy || agentOffline;

  // Whether a stage can be manually run
  const canRunStage = (stageKey) => {
    const s = stagesState[stageKey];
    if (!s) return false;
    const status = s.status;
    if (isRunningStatus(status)) return false;
    if (status === "waiting_review") return false;
    const prereqs = typeMeta.prerequisites[stageKey] || [];
    for (const p of prereqs) {
      if (stagesState[p]?.status !== "passed") return false;
    }
    return true;
  };

  // Stage summary text
  const stageSummary = (stageKey) => {
    const s = stagesState[stageKey];
    if (!s) return "";
    if (s.status === "passed") return t("pipeline.completedAt", { time: formatTime(s.completedAt) });
    // The top-right badge already shows the pause state, so a paused card keeps
    // its stage info here: show the (first) start time, same as running/regressing.
    // Paused stages keep startedAt, so they simply fall through to this branch.
    if (
      (s.status === "running" ||
        s.status === "regressing" ||
        s.status === "paused") &&
      s.startedAt
    )
      return t("pipeline.startedAt", { time: formatTime(s.startedAt) });
    if (s.status === "failed" && s.error) {
      const err = s.error.length > 40 ? s.error.slice(0, 40) + "…" : s.error;
      return err;
    }
    if (s.status === "blocked" && s.error) {
      const err = s.error.length > 40 ? s.error.slice(0, 40) + "…" : s.error;
      return err;
    }
    return "";
  };

  // Stage duration text for finished stages.
  // Orchestrated pipelines carry segments (real run segments; waiting/reset periods
  // produce none); summing them gives exact duration (unclosed segments use now).
  // Without segments (legacy pipelines / pre-existing data) fall back to the span.
  const stageDurationText = (stageKey) => {
    const s = stagesState[stageKey];
    if (!s) return "";
    if (Array.isArray(s.segments) && s.segments.length > 0) {
      let ms = 0;
      for (const seg of s.segments) {
        const start = seg.startedAt ? new Date(seg.startedAt).getTime() : NaN;
        const end = seg.completedAt
          ? new Date(seg.completedAt).getTime()
          : Date.now();
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          ms += end - start;
        }
      }
      return formatDurationPrecise(Math.floor(ms / 1000));
    }
    const start = s.startedAt ? new Date(s.startedAt).getTime() : NaN;
    const end = s.completedAt ? new Date(s.completedAt).getTime() : NaN;
    if (isNaN(start) || isNaN(end) || end < start) return "";
    return formatDurationPrecise(Math.floor((end - start) / 1000));
  };

  // Compute total runtime: the server already accumulates "real run segments" into
  // rawState.runningMs (pauses/stops/idle gaps are excluded), so here we only add the
  // currently live segment. Old states without runningMs are estimated by migration.
  const computePipelineDuration = () => {
    const baseMs =
      typeof rawState?.runningMs === "number" ? rawState.runningMs : 0;
    const startTs = rawState?.runStartTs;
    const liveRunning = stages.some((s) => {
      const st = stagesState[s.key]?.status;
      return st === "running" || st === "retrying" || st === "rolling_back";
    });
    if (baseMs === 0 && !liveRunning) return null;
    const liveMs =
      liveRunning && typeof startTs === "number" && startTs > 0
        ? Math.max(0, Date.now() - startTs)
        : 0;
    return Math.max(0, Math.floor((baseMs + liveMs) / 1000));
  };

  const pipelineDurationSeconds = computePipelineDuration();

  if (!project) {
    return (
      <div className="pw-root">
        <div className="pw-empty">{t("project.selectFirst")}</div>
      </div>
    );
  }

  if (fetchErr && !rawState) {
    return (
      <div className="pw-root">
        <div className="pw-empty pw-err">
          {t("pipeline.loadFailed", { msg: fetchErr })}
          <div style={{ marginTop: 8 }}>
            <button className="tiny" onClick={fetchPipeline}>{t("common.retry")}</button>
          </div>
        </div>
      </div>
    );
  }

  const selectedStageMeta = selectedStage
    ? stages.find((s) => s.key === selectedStage)
    : null;

  return (
    <div className="pw-root">
      {/* Hero */}
      <div className="pw-hero">
        <div className="pw-hero-row">
          <div className="pw-hero-item pw-hero-item-project">
            <span className="pw-hero-label">{t("nav.project")}</span>
            <span className="pw-hero-value" title={project}>{project}</span>
          </div>
          <div className="pw-hero-item">
            <span className="pw-hero-label">{t("pipeline.refactorType")}</span>
            <span className="pw-hero-value">
              <select
                className="pw-type-select"
                value={selectedType}
                onChange={(e) => setSelectedType(e.target.value)}
                disabled={actionLoading}
              >
                {availableTypes.map((type) => (
                  <option key={type.id} value={type.id}>
                    {t(type.label)}{type.enabled === false ? t("pipeline.notEnabledSuffix") : ""}
                  </option>
                ))}
              </select>
            </span>
          </div>
          <div className="pw-hero-item" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <span className="pw-hero-label">{t("pipeline.autoReview")}</span>
            <label
              className="pw-toggle"
              title={
                pipelineStarted && !allPassed
                  ? t("pipeline.notChangableWhileRunning")
                  : undefined
              }
            >
              <input
                type="checkbox"
                checked={isAutoReview}
                onChange={handleToggleAutoReview}
                disabled={actionLoading || (pipelineStarted && !allPassed)}
              />
              <span className="pw-toggle-slider"></span>
            </label>
          </div>
          <div className="pw-hero-item">
            <span className="pw-hero-label">{t("common.status")}</span>
            <span className="pw-hero-value">
              {isPaused ? (
                <span className="pw-badge pw-waiting">{t("status.paused")}</span>
              ) : anyFailed ? (
                <span className="pw-badge pw-failed">{t("status.failed")}</span>
              ) : anyWaitingReview ? (
                <span className="pw-badge pw-waiting">{t("status.awaitingReview")}</span>
              ) : anyRunning || (completedCount > 0 && completedCount < stages.length) ? (
                <span className="pw-badge pw-running">{t("status.running")}</span>
              ) : completedCount === stages.length ? (
                <span className="pw-badge pw-passed">{t("status.completed")}</span>
              ) : (
                <span className="pw-badge">{t("pipeline.status.notStarted")}</span>
              )}
            </span>
          </div>
          <div className="pw-hero-item">
            <span className="pw-hero-label">{t("pipeline.progress")}</span>
            <span className="pw-hero-value">{completedCount} / {stages.length}</span>
          </div>
          {pipelineDurationSeconds != null && (
            <div className="pw-hero-item">
              <span className="pw-hero-label">{t("pipeline.duration")}</span>
              <span className="pw-hero-value">{formatDuration(pipelineDurationSeconds)}</span>
            </div>
          )}
        </div>
        <div className="pw-hero-actions">
          {(() => {
            const showPause = anyRunning && !isPaused;
            const label = showPause
              ? t("pipeline.pauseAction")
              : isStopped
              ? t("pipeline.startPipeline")
              : isPaused
              ? t("pipeline.resumeAction")
              : completedCount === 0
              ? t("pipeline.startPipeline")
              : t("pipeline.continueAction");
            const onClick = showPause ? handlePause : handleRunPipeline;
            // Start/continue is disabled while the Agent is offline: the user
            // must click the sidebar "Reconnect" first. handleRunPipeline still runs
            // ensureAgentConnected as a safety net for the brief window where
            // the status still says "connected" but the socket already closed.
            const disabled = actionLoading || isLockedOut() || agentBusy || agentOffline;
            return (
              <button
                className={`pw-icon-btn ${showPause ? "pw-icon-pause" : "pw-icon-start"}`}
                disabled={disabled}
                onClick={onClick}
                aria-label={label}
                title={agentOffline && !showPause ? t("agent.notConnectedReconnect") : label}
              >
                {showPause ? (
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <rect x="4" y="3" width="3" height="10" rx="0.6" fill="currentColor" />
                    <rect x="9" y="3" width="3" height="10" rx="0.6" fill="currentColor" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M4 3.2v9.6a.6.6 0 0 0 .92.51l7.6-4.8a.6.6 0 0 0 0-1.02l-7.6-4.8A.6.6 0 0 0 4 3.2z" fill="currentColor" />
                  </svg>
                )}
              </button>
            );
          })()}
          <button
            className={`pw-icon-btn ${allPassed ? "pw-icon-reset" : "pw-icon-stop"}`}
            disabled={actionLoading || !rawState || isLockedOut() || agentBusy || agentOffline}
            onClick={() => setStopConfirmOpen(true)}
            aria-label={allPassed ? t("pipeline.resetPipeline") : t("pipeline.stopPipeline")}
            title={allPassed ? t("pipeline.resetPipeline") : t("pipeline.stopPipeline")}
          >
            {allPassed ? (
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path
                  d="M13.65 6.5A6 6 0 1 0 12 12.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
                <path
                  d="M14.5 2.5v4h-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="currentColor" />
              </svg>
            )}
          </button>
        </div>
      </div>

      {/* Stop confirmation dialog */}
      {stopConfirmOpen && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setStopConfirmOpen(false);
          }}
        >
          <div
            className="modal confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pw-stop-title"
          >
            <div className="modal-header">
              <strong id="pw-stop-title">{allPassed ? t("pipeline.resetPipeline") : t("pipeline.stopPipeline")}</strong>
              <button
                className="icon-btn"
                onClick={() => setStopConfirmOpen(false)}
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
              {allPassed
                ? t("pipeline.confirmResetQ")
                : t("pipeline.confirmStopQ")}
              <br />
              {t("pipeline.resetWarning")}
              <br />
            </div>
            <div className="modal-footer">
              <button onClick={() => setStopConfirmOpen(false)} disabled={actionLoading}>
                {t("common.cancel")}
              </button>
              <button
                className="danger"
                onClick={async () => {
                  setStopConfirmOpen(false);
                  await handleStop();
                }}
                disabled={actionLoading}
              >
                {allPassed ? t("common.reset") : t("common.stop")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Retry confirmation dialog */}
      {retryConfirm.open && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRetryConfirm((prev) => ({ ...prev, open: false }));
          }}
        >
          <div
            className="modal confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pw-retry-title"
          >
            <div className="modal-header">
              <strong id="pw-retry-title">{t("pipeline.retryStage")}</strong>
              <button
                className="icon-btn"
                onClick={() => setRetryConfirm((prev) => ({ ...prev, open: false }))}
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
              {t("pipeline.confirmRetryStageQ", { stage: <strong>{t(retryConfirm.stageLabel)}</strong> })}
              <br />
              {t("pipeline.retryStageWarning")}
            </div>
            <div className="modal-footer">
              <button onClick={() => setRetryConfirm((prev) => ({ ...prev, open: false }))} disabled={actionLoading}>
                {t("common.cancel")}
              </button>
              <button
                className="retry"
                onClick={async () => {
                  const key = retryConfirm.stageKey;
                  setRetryConfirm({ open: false, stageKey: null, stageLabel: "" });
                  if (key) await handleRunStage(key);
                }}
                disabled={actionLoading}
              >
                {t("common.retry")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stage rails */}
      <div className="pw-rails">
        {stages.map((stage, idx) => {
          const s = stagesState[stage.key] || {};
          const rawStatus = s.status || "pending";
          const status = isPaused && rawStatus === "running" ? "paused" : rawStatus;
          const isSelected = selectedStage === stage.key;
          const summary = stageSummary(stage.key);

          return (
            <React.Fragment key={stage.key}>
              {idx > 0 && <div className="pw-rail-connector" />}
              <div
                className={`pw-stage-card ${isSelected ? "pw-selected" : ""} ${STATUS_CLASSES[status] || ""}`}
                onClick={() => setSelectedStage(isSelected ? null : stage.key)}
              >
                <div className="pw-stage-header">
                  <span className="pw-stage-name">{t(stage.label)}</span>
                  <StatusBadge status={status} title={s.error || undefined} />
                </div>
                {summary && <div className="pw-stage-summary">{summary}</div>}
                {(() => {
                  const dur = stageDurationText(stage.key);
                  return dur ? <div className="pw-stage-duration">{t("pipeline.took", { dur })}</div> : null;
                })()}
                <div className="pw-stage-actions">
                  {(() => {
                    const showRetry =
                      (status === "failed" || status === "blocked" || status === "passed" || status === "paused") &&
                      !(anyRunning && !isPaused);
                    return (
                      <button
                        className="pw-stage-run-btn"
                        disabled={
                          actionLoading || isLockedOut() || agentBusy || agentOffline || !showRetry
                        }
                        style={{ visibility: showRetry ? "visible" : "hidden" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRetryConfirm({ open: true, stageKey: stage.key, stageLabel: stage.label });
                        }}
                      >
                        {t("common.retry")}
                      </button>
                    );
                  })()}
                </div>
              </div>
            </React.Fragment>
          );
        })}
      </div>

      {/* Stage detail */}
      {selectedStageMeta && (
        <div className="pw-detail" ref={detailRef}>
          <h3 className="pw-detail-title">
            {t(selectedStageMeta.label)}
            <button className="tiny" style={{ marginLeft: "auto" }} onClick={() => setSelectedStage(null)}>
              {t("common.close")}
            </button>
          </h3>
          <StageDetail
            type={selectedType}
            stage={selectedStageMeta}
            stages={stagesState}
            project={project}
            toast={toast}
            onCompleteReview={handleCompleteReview}
            registerSave={(fn) => { saveReviewRef.current = fn; }}
            controlsLocked={controlsLocked}
          />
        </div>
      )}
    </div>
  );
}
