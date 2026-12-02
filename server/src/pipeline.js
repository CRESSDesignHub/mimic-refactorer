import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import stateless, { validators as statelessValidators } from "./pipelines/stateless.js";
import heterogeneity, { validators as heterogeneityValidators } from "./pipelines/heterogeneity.js";
import { resolveAgent } from "./agent.js";

// ---------------------------------------------------------------------------
// Pipeline registry
// ---------------------------------------------------------------------------

const BUILTIN_TYPES = [stateless, heterogeneity];
const typesById = new Map(BUILTIN_TYPES.map((t) => [t.id, t]));

export const DEFAULT_TYPE = "stateless";

export const validators = {
  ...statelessValidators,
  ...heterogeneityValidators,
};

export function getPipelineType(typeId) {
  return typesById.get(typeId) || typesById.get(DEFAULT_TYPE);
}

export function listPipelineTypes() {
  return BUILTIN_TYPES.map(({ id, label, stages }) => ({ id, label, stages }));
}

export function getAllArtifactFiles() {
  const files = new Set();
  for (const type of BUILTIN_TYPES) {
    for (const list of [
      Object.values(type.artifacts || {}),
      Object.values(type.reportArtifacts || {}),
      Object.values(type.logArtifacts || {}),
      [type.sharedArtifacts || []],
    ]) {
      for (const arr of list) {
        for (const f of arr) files.add(f);
      }
    }
  }
  return files;
}

/**
 * Return every file that a pipeline type may write into the project
 * directory: stage artifacts, reports, logs, shared (orchestration-level)
 * artifacts and the shared stage-status file. Used by the project zip
 * download to avoid bundling generated pipeline outputs together with the
 * user's source code.
 */
export function getAllPipelineOutputFiles() {
  const files = new Set();
  for (const type of BUILTIN_TYPES) {
    for (const list of [
      Object.values(type.artifacts || {}),
      Object.values(type.reportArtifacts || {}),
      Object.values(type.logArtifacts || {}),
      [type.sharedArtifacts || []],
    ]) {
      for (const arr of list) {
        for (const f of arr) files.add(f);
      }
    }
    if (type.stageStatusFile) files.add(type.stageStatusFile);
  }
  return files;
}

/**
 * Return the list of on-disk artifact filenames (stage artifacts, reports
 * and logs) associated with a concrete stage of a transformation type.
 */
export function getStageArtifactFiles(typeId, stage) {
  const type = getPipelineType(typeId);
  const files = new Set();
  for (const key of ["artifacts", "reportArtifacts", "logArtifacts", "extraArtifacts"]) {
    const arr = type[key]?.[stage];
    if (Array.isArray(arr)) {
      for (const f of arr) files.add(f);
    }
  }
  return Array.from(files);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeProjectName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "project";
}

function projectDir(workspaceRoot, projectName) {
  return path.resolve(workspaceRoot, safeProjectName(projectName));
}

function stateDir(stateRoot, projectName, type) {
  return path.join(stateRoot, type, safeProjectName(projectName));
}

// Map of filename → artifact subdirectory, built from the pipeline registry.
// This allows each pipeline type to store its artifacts in a dedicated subdir.
const artifactSubdirByFile = new Map();
for (const t of BUILTIN_TYPES) {
  const subdir = t.artifactSubdir || ".";
  for (const list of [
    Object.values(t.artifacts || {}),
    Object.values(t.reportArtifacts || {}),
    Object.values(t.logArtifacts || {}),
    [t.sharedArtifacts || []],
  ]) {
    for (const arr of list) {
      for (const f of arr) artifactSubdirByFile.set(f, subdir);
    }
  }
  if (t.stageStatusFile) artifactSubdirByFile.set(t.stageStatusFile, subdir);
}

function getArtifactSubdir(typeId) {
  const t = getPipelineType(typeId);
  return t?.artifactSubdir || ".";
}

export function getArtifactSubdirForFile(fileName) {
  return artifactSubdirByFile.get(fileName) || ".";
}

function artifactFilePath(projDirPath, typeId, fileName) {
  return path.join(projDirPath, getArtifactSubdir(typeId), fileName);
}

// ---------------------------------------------------------------------------
// Pipeline Manager
// ---------------------------------------------------------------------------

export function createPipelineManager({
  workspaceRoot,
  stateRoot,
  dispatch,
  signal,
  getSessionIdleMs,
  // Agent ids that only trust the explicit stage-status file (never the
  // artifact heuristics) when deciding whether a stage has finished.
  statusFileOnlyAgents = new Set(["opencode"]),
  // Agent ids that get an ESC interrupt right before a new stage prompt is
  // dispatched (safety net if the TUI is still emitting).
  interruptBeforeDispatchAgents = new Set(["opencode"]),
}) {
  function getType(typeId) {
    return getPipelineType(typeId);
  }

  // Status of a stage that is "really running". Paused/stopped/idle gaps are not running.
  const ACTIVE_STATUSES = new Set(["running", "retrying", "rolling_back"]);
  function isStageActive(st) {
    return ACTIVE_STATUSES.has(st && st.status);
  }

  // Settle running intervals into state.runningMs: keep runStartTs while any stage runs, otherwise add the
  // [runStartTs, now] range to runningMs and clear it. Hooked onto savePipeline so every save syncs it, ensuring
  // each "running → not running" transition is accumulated accurately.
  // Effect: idle time during pauses, stops, or cross-day retries is never counted as running.
  function syncRunningAccumulator(state, now = Date.now()) {
    const anyActive = Object.values(state.stages || {}).some(isStageActive);
    if (anyActive) {
      if (state.runStartTs == null) state.runStartTs = now;
    } else if (state.runStartTs != null) {
      state.runningMs = (state.runningMs || 0) + (now - state.runStartTs);
      state.runStartTs = null;
    }
  }

  async function loadPipeline(projectName, type = DEFAULT_TYPE) {
    const projDirPath = projectDir(workspaceRoot, projectName);
    try {
      const st = await fsp.stat(projDirPath);
      if (!st.isDirectory()) throw new Error("not a directory");
    } catch {
      throw Object.assign(new Error("project not found"), { status: 404 });
    }

    const dir = stateDir(stateRoot, projectName, type);
    const file = path.join(dir, "pipeline.json");
    try {
      const raw = await fsp.readFile(file, "utf8");
      const state = JSON.parse(raw);
      // Migrate older states that stored review metadata on a global `state.review`
      // object instead of per-stage `stage.review`.
      const t = getType(type);
      const reviewStages = new Set(Object.keys(t.reviewGates || {}));
      for (const s of t.stages) {
        const ss = state.stages[s];
        if (ss && typeof ss.review !== "boolean") {
          ss.review = reviewStages.has(s) ? false : true;
        }
      }
      // Migrate old states: when there is no runningMs field, do a one-time estimate
      // from the sum of each stage's [startedAt, completedAt] ranges (minus paused
      // duration); if a stage is running, start the live segment from its start time.
      if (typeof state.runningMs !== "number") {
        let est = 0;
        let activeStart = null;
        for (const s of t.stages) {
          const ss = state.stages[s];
          if (!ss) continue;
          const start = ss.startedAt ? Date.parse(ss.startedAt) : NaN;
          const end = ss.completedAt ? Date.parse(ss.completedAt) : NaN;
          if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
            est += end - start;
          }
          if (isStageActive(ss) && Number.isFinite(start)) {
            activeStart =
              activeStart == null ? start : Math.min(activeStart, start);
          }
        }
        state.runningMs = Math.max(0, est - (state.pausedDurationMs || 0));
        state.runStartTs = activeStart;
      }
      return state;
    } catch {
      const def = defaultPipelineState(projectName, type);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(def, null, 2), "utf8");
      return def;
    }
  }

  async function savePipeline(projectName, state, type = DEFAULT_TYPE) {
    // Settle the running interval before saving: keep runningMs/runStartTs in sync with the current stage status.
    syncRunningAccumulator(state);
    state.updatedAt = Date.now();
    const dir = stateDir(stateRoot, projectName, type);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      path.join(dir, "pipeline.json"),
      JSON.stringify(state, null, 2),
      "utf8"
    );
  }

  function defaultPipelineState(projectName, type = DEFAULT_TYPE) {
    const t = getType(type);
    const reviewStages = new Set(Object.keys(t.reviewGates || {}));
    const stages = {};
    for (const s of t.stages) {
      stages[s] = {
        status: "pending",
        startedAt: null,
        completedAt: null,
        segments: [],
        error: null,
        retryCount: 0,
        review: reviewStages.has(s) ? false : true,
      };
    }
    for (const s of t.initialReadyStages || []) {
      if (stages[s]) stages[s].status = "ready";
    }
    return {
      projectName,
      type,
      autoAdvance: true,
      autoReview: true,
      paused: false,
      stopped: false,
      pausedAt: null,
      pausedDurationMs: 0,
      // Accumulated real running time (ms): only intervals with a stage running count;
      // pauses/stops/idle gaps (e.g. retried next day) don't. runStartTs is the start of the current segment.
      runningMs: 0,
      runStartTs: null,
      agent: null,
      stages,
      updatedAt: Date.now(),
    };
  }

  /** Check whether ALL required artifacts for a stage exist in the project dir. */
  async function artifactExists(projectName, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const artifacts = t.artifacts[stage];
    const reportArtifacts = (t.reportArtifacts || {})[stage];
    const hasArtifacts = (artifacts && artifacts.length > 0) || (reportArtifacts && reportArtifacts.length > 0);
    if (!hasArtifacts) return false;
    const projDirPath = projectDir(workspaceRoot, projectName);
    if (artifacts && artifacts.length > 0) {
      for (const artifact of artifacts) {
        const filePath = artifactFilePath(projDirPath, type, artifact);
        try {
          const st = await fsp.stat(filePath);
          if (!st.isFile() || st.size === 0) return false;
          const content = await fsp.readFile(filePath, "utf8");
          JSON.parse(content);
        } catch {
          return false;
        }
      }
    }
    if (reportArtifacts && reportArtifacts.length > 0) {
      for (const artifact of reportArtifacts) {
        const filePath = artifactFilePath(projDirPath, type, artifact);
        try {
          const st = await fsp.stat(filePath);
          if (!st.isFile() || st.size === 0) return false;
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  /** Get the latest mtime (ms) among all artifacts for a stage, or null if none exist. */
  async function getArtifactMtime(projectName, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const artifacts = t.artifacts[stage];
    if (!artifacts || artifacts.length === 0) return null;
    const projDirPath = projectDir(workspaceRoot, projectName);
    let maxMtime = null;
    for (const artifact of artifacts) {
      const filePath = artifactFilePath(projDirPath, type, artifact);
      try {
        const st = await fsp.stat(filePath);
        if (!st.isFile()) continue;
        if (maxMtime === null || st.mtimeMs > maxMtime) {
          maxMtime = st.mtimeMs;
        }
      } catch {
        // ignore missing files
      }
    }
    return maxMtime;
  }

  /** Read the primary artifact status for a stage. */
  async function readArtifactStatus(
    projectName,
    stage,
    currentStage,
    type = DEFAULT_TYPE
  ) {
    const t = getType(type);
    const artifacts = t.artifacts[stage];
    if (!artifacts || artifacts.length === 0) return null;
    const projDirPath = projectDir(workspaceRoot, projectName);
    const filePath = artifactFilePath(projDirPath, type, artifacts[0]);
    try {
      const fileStat = await fsp.stat(filePath);
      if (currentStage?.startedAt) {
        const startedMs = Date.parse(currentStage.startedAt);
        if (Number.isFinite(startedMs) && fileStat.mtimeMs < startedMs) {
          return null;
        }
      }
      const content = await fsp.readFile(filePath, "utf8");
      const data = JSON.parse(content);

      // Type-specific status inference. Keep the existing heuristics for
      // stateless; other types fall back to "artifact exists => passed".
      if (type === "stateless") {
        if (stage === "testgen") {
          if (data.meta) {
            const { failed = 0, blocked = 0, total_cases = 0 } = data.meta;
            if (total_cases > 0 && failed === 0 && blocked === 0) return "passed";
            if (failed > 0) return "failed";
            if (blocked > 0) return "blocked";
            return "passed";
          }
        }
        if (stage === "refactor") {
          if (data.status === "passed") return "passed";
          if (data.status === "failed") return "failed";
          if (data.status === "rolled_back") return "failed";
        }
        if (stage === "test") {
          // Stage 4 artifact is the post-refactor stateless analysis data, same schema as stateless-analysis-data.json
          const items = Array.isArray(data.items) ? data.items : null;
          if (items == null) {
            return "failed";
          }
          for (const it of items) {
            if (
              !it.id ||
              !it.verdict ||
              !it.where ||
              typeof it.where.file !== "string" ||
              !Array.isArray(it.where.line_range) ||
              it.where.line_range.length !== 2 ||
              typeof it.what !== "string" ||
              typeof it.reason !== "string"
            ) {
              return "failed";
            }
          }
          if (data.conclusion === "passed") return "passed";
          if (data.conclusion === "failed" || data.conclusion === "regression")
            return "failed";
          return "passed";
        }
      }

      // Default: artifact exists and is valid JSON => passed
      return "passed";
    } catch {
      return null;
    }
  }

  /** Read the shared stage-status file for a stage's explicit done marker. */
  async function readStageStatus(
    projectName,
    stage,
    currentStage,
    type = DEFAULT_TYPE
  ) {
    const t = getType(type);
    const fileName = t.stageStatusFile;
    if (!fileName) return null;
    const projDirPath = projectDir(workspaceRoot, projectName);
    const filePath = artifactFilePath(projDirPath, type, fileName);
    try {
      const fileStat = await fsp.stat(filePath);
      if (currentStage?.startedAt) {
        const startedMs = Date.parse(currentStage.startedAt);
        if (Number.isFinite(startedMs) && fileStat.mtimeMs < startedMs) {
          return null;
        }
      }
      const content = await fsp.readFile(filePath, "utf8");
      const data = JSON.parse(content);
      const entry = data?.[stage];
      if (!entry || typeof entry !== "object") return null;
      const status = entry.status;
      if (!status || !["passed", "failed", "blocked"].includes(status)) {
        return null;
      }
      return {
        status,
        completedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  /** Orchestrated pipeline: read the raw entries of the status file and the checkpoint current_stage in one shot.
   *  Unlike readStageStatus, this does not filter status validity (includes "running"; used to sync the agent
   *  resetting a passed stage back to {"status":"running"} during convergence regression). */
  async function readRawPulse(projectName, type = DEFAULT_TYPE) {
    const t = getType(type);
    const fileName = t.stageStatusFile;
    if (!fileName) return null;
    const filePath = artifactFilePath(
      projectDir(workspaceRoot, projectName),
      type,
      fileName
    );
    try {
      const data = JSON.parse(await fsp.readFile(filePath, "utf8"));
      const entries = {};
      for (const stage of t.stages) {
        const entry = data?.[stage];
        if (entry && typeof entry === "object") entries[stage] = entry;
      }
      const cs = data?.pipeline?.current_stage;
      const rnd = data?.pipeline?.convergence_round;
      const rvw = data?.pipeline?.review;
      return {
        entries,
        currentStage:
          typeof cs === "string" && t.stages.includes(cs) ? cs : null,
        convergenceRound: Number.isFinite(rnd) ? rnd : 0,
        review: rvw === "on" || rvw === "off" ? rvw : null,
      };
    } catch {
      return null;
    }
  }

  // Must be deleted entirely on a fresh start / stop / reset.
  async function deleteStageStatusFile(projectName, type = DEFAULT_TYPE) {
    const t = getType(type);
    const fileName = t.stageStatusFile;
    if (!fileName) return;
    const filePath = artifactFilePath(
      projectDir(workspaceRoot, projectName),
      type,
      fileName
    );
    try {
      await fsp.unlink(filePath);
      console.log(`[pipeline cleanup] removed status file ${filePath}`);
    } catch {
      // ignore missing file
    }
  }

  /** Check if prerequisites for a stage are met. */
  function prerequisitesMet(state, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const prereqs = t.prerequisites[stage] || [];
    for (const p of prereqs) {
      const s = state.stages[p];
      if (!s || s.status !== "passed") return false;
    }
    return true;
  }

  /** Find the next stage that should be "ready" based on prerequisites. */
  function updateReadyStatus(state, type = DEFAULT_TYPE) {
    const t = getType(type);
    for (const stage of t.stages) {
      const s = state.stages[stage];
      if (s.status === "pending" && prerequisitesMet(state, stage, type)) {
        s.status = "ready";
      }
    }
  }

  /** Reset all downstream stages to pending when a stage is re-run. */
  function resetDownstream(state, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const stageIndex = t.stages.indexOf(stage);
    for (let i = stageIndex + 1; i < t.stages.length; i++) {
      const ds = t.stages[i];
      const s = state.stages[ds];
      if (s.status !== "pending" && s.status !== "running") {
        s.status = "pending";
        s.startedAt = null;
        s.completedAt = null;
        s.segments = [];
        s.error = `${stage} 重新运行，${ds} 已重置为待执行`;
      }
    }

    // Only re-running the review-gated stage itself resets its review conclusion
    // (needs re-confirmation); re-running downstream stages (testgen/refactor) doesn't
    // affect already-passed reviews. Previously it reset approved upstream stages to
    // pending, so stage 1 became ready again after re-running stage 2 and auto-ran.
    const reviewStages = Object.keys(t.reviewGates || {});
    if (reviewStages.includes(stage)) {
      state.stages[stage].review = false;
    }
  }

  /** Get the first stage that is "ready" (for auto-advance). */
  function firstReadyStage(state, type = DEFAULT_TYPE) {
    const t = getType(type);
    for (const stage of t.stages) {
      const status = state.stages[stage].status;
      if (
        (status === "ready" || status === "retrying") &&
        prerequisitesMet(state, stage, type)
      ) {
        return stage;
      }
    }
    return null;
  }

  /** Attempt to auto-advance to the next ready stage. */
  async function autoAdvance(
    projectName,
    state,
    type = DEFAULT_TYPE,
    agent = "claude",
    options = {}
  ) {
    if (state.paused || !state.autoAdvance) return state;
    const next = firstReadyStage(state, type);
    if (!next) return state;
    // Orchestrated pipeline (stateless): downstream stages are driven by the same
    // initial orchestration prompt, the agent advances autonomously and the backend
    // no longer dispatches per stage — only the first stage (nothing passed yet) needs it.
    const t = getType(type);
    if (
      t.orchestrated &&
      t.stages.some((s) => state.stages[s].status === "passed")
    ) {
      return state;
    }
    // The whole pipeline pins the agent persisted at start-up, so advancing stages
    // never switches agent via the request's ?agent and creates a fresh session.
    const effectiveAgent = state.agent || agent;
    return await dispatchStage(projectName, state, next, type, effectiveAgent, options);
  }

  /** Dispatch a stage: build prompt, write to PTY, update state. */
  async function dispatchStage(
    projectName,
    state,
    stage,
    type = DEFAULT_TYPE,
    agent = "claude",
    options = {}
  ) {
    const t = getType(type);
    const effectiveAgent = state.agent || agent;
    const builder = t.promptBuilders[stage];
    if (!builder) {
      state.stages[stage].status = "blocked";
      state.stages[stage].error = `没有可用的 prompt 构建器`;
      await savePipeline(projectName, state, type);
      return state;
    }

    const projDirPath = projectDir(workspaceRoot, projectName);
    const stageState = state.stages[stage];
    const isRetry =
      stageState.status === "retrying" || stageState.status === "rolling_back";
    // The orchestration skill's review mode is decided by --review on|off. An
    // explicit ?review= from the caller wins; otherwise fall back to the backend
    // autoReview toggle (autoReview=false ⇒ manual review / --review on) so the
    // UI "Auto Review" switch actually controls the skill instead of being ignored.
    const reviewFlag =
      options.review !== undefined && options.review !== ""
        ? options.review
        : state.autoReview === false
          ? "on"
          : "off";
    const prompt = builder(projDirPath, {
      retry: isRetry,
      retryCount:
        stageState.retryCount ||
        (t.stages.includes("test") ? state.stages.test.retryCount : 0) ||
        0,
      stage,
      stageStatusFile: t.stageStatusFile,
      from: options.from,
      review: reviewFlag,
    });

    // skipCleanup is used when we want to continue a stage instead of starting
    // it from scratch (e.g. resuming a paused pipeline). In that case we keep
    // existing artifacts so the agent can pick up where it left off.
    if (!options.skipCleanup) {
      const stageArtifacts = [
        ...(t.artifacts[stage] || []),
        ...(t.reportArtifacts[stage] || []),
        ...(t.logArtifacts[stage] || []),
      ];
      for (const artifact of stageArtifacts) {
        const filePath = artifactFilePath(projDirPath, type, artifact);
        try {
          await fsp.unlink(filePath);
          console.log(`[pipeline cleanup] removed ${filePath}`);
        } catch (err) {
          if (err.code !== "ENOENT") {
            console.warn(
              `[pipeline cleanup] failed to remove ${filePath}: ${err.message}`
            );
          }
        }
      }
    }

    if (isRetry && t.stages.includes("test")) {
      state.stages.test.status = "pending";
      state.stages.test.error = null;
    }
    stageState.status = "running";
    stageState.startedAt = new Date().toISOString();
    stageState.error = null;
    // A fresh dispatch is a new run of this stage: any previous auto-resume flag is stale.
    delete stageState.resumeDispatchedAt;
    // Open the initial running segment here. The reconcile loop only opens segments
    // when a stage transitions status inside the loop; for the stage this dispatch
    // is for, it is already "running" by the time the loop runs, so it early-exits
    // and would otherwise never get a segment — leaving stage 1 with no duration
    // displayable before it completes (review-pause / paused).
    if (!Array.isArray(stageState.segments)) stageState.segments = [];
    const lastSeg = stageState.segments[stageState.segments.length - 1];
    if (!lastSeg || lastSeg.completedAt) {
      stageState.segments.push({ startedAt: new Date().toISOString() });
    }
    await savePipeline(projectName, state, type);

    try {
      // Both agents now go through reconcile's settle gate before this stage
      // is dispatched: the previous stage is only marked complete once the
      // agent has gone quiet, so the prompt normally lands on an idle input
      // prompt. For OpenCode we still interrupt (ESC) right before dispatch
      // as a safety net in case it is somehow still emitting — at this point
      // it is idle, so the ESC is effectively a no-op.
      //
      // Claude Code must NOT be ESC-interrupted: it puts Claude into an
      // "Interrupted" state where a subsequent prompt write gets swallowed
      // (observed: the pipeline marks the next stage running but the agent
      // never receives the prompt).
      if (
        interruptBeforeDispatchAgents.has(effectiveAgent) &&
        typeof signal === "function"
      ) {
        try {
          await signal(projectName, "pause", effectiveAgent);
          // Give the agent enough time to process the interrupt and settle
          await new Promise((r) => setTimeout(r, 1500));
        } catch {
          // Best-effort interrupt; ignore if it fails
        }
      }

      await dispatch(projectName, prompt, effectiveAgent);
    } catch (e) {
      state.stages[stage].status = "blocked";
      state.stages[stage].error = `调度失败: ${e.message}`;
      await savePipeline(projectName, state, type);
    }

    return state;
  }

  /**
   * Remove artifacts, snapshots, and stage-status entries for `stage` and all
   * downstream stages. Used when a pipeline is freshly started or a stage is
   * manually retried, so that downstream outputs are not reused.
   */
  async function cleanupFromStage(projectName, state, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const stageIndex = t.stages.indexOf(stage);
    if (stageIndex === -1) return;

    const projDirPath = projectDir(workspaceRoot, projectName);
    const subdir = getArtifactSubdir(type);
    const artifactSubdirPath = path.join(projDirPath, subdir);

    // 0. Fresh start from the very first stage: wipe the entire dedicated
    // artifact directory (covering untracked outputs such as coverage
    // reports) and recreate it empty, so the new run starts completely clean.
    // Only safe when the pipeline writes into its own subdir (e.g. .stateless)
    // — never when it writes into the project root directly (subdir ".").
    if (stageIndex === 0 && subdir && subdir !== ".") {
      await fsp.rm(artifactSubdirPath, { recursive: true, force: true });
      await fsp.mkdir(artifactSubdirPath, { recursive: true });
      console.log(`[pipeline cleanup] removed ${artifactSubdirPath}`);
      return;
    }

    // 1. Delete artifacts for the target stage and all downstream stages.
    for (let i = stageIndex; i < t.stages.length; i++) {
      const s = t.stages[i];
      const stageArtifacts = [
        ...(t.artifacts[s] || []),
        ...(t.reportArtifacts[s] || []),
        ...(t.logArtifacts[s] || []),
      ];
      for (const artifact of stageArtifacts) {
        const filePath = artifactFilePath(projDirPath, type, artifact);
        try {
          await fsp.unlink(filePath);
          console.log(`[pipeline cleanup] removed ${filePath}`);
        } catch (err) {
          if (err.code !== "ENOENT") {
            console.warn(
              `[pipeline cleanup] failed to remove ${filePath}: ${err.message}`
            );
          }
        }
      }
    }

    // 2. Delete the .snapshots directory if it exists.
    const snapshotsDir = path.join(artifactSubdirPath, ".snapshots");
    try {
      await fsp.rm(snapshotsDir, { recursive: true, force: true });
      console.log(`[pipeline cleanup] removed ${snapshotsDir}`);
    } catch (err) {
      console.warn(
        `[pipeline cleanup] failed to remove ${snapshotsDir}: ${err.message}`
      );
    }

    // 3. Clear the target stage and all downstream stages from the shared
    // stage-status file, removing their keys entirely.
    const statusFileName = t.stageStatusFile;
    if (statusFileName) {
      const statusFilePath = path.join(artifactSubdirPath, statusFileName);
      try {
        const content = await fsp.readFile(statusFilePath, "utf8");
        const data = JSON.parse(content);
        for (let i = stageIndex; i < t.stages.length; i++) {
          delete data[t.stages[i]];
        }
        await fsp.writeFile(
          statusFilePath,
          JSON.stringify(data, null, 2),
          "utf8"
        );
        console.log(
          `[pipeline cleanup] cleared stage status keys from ${stage} onward in ${statusFilePath}`
        );
      } catch (err) {
        if (err.code !== "ENOENT") {
          console.warn(
            `[pipeline cleanup] failed to update ${statusFilePath}: ${err.message}`
          );
        }
      }
    }
  }

  /** Detect human edits to review data after a review gate was completed. */
  async function invalidateChangedReview(projectName, state, type = DEFAULT_TYPE) {
    return false;
  }

  /**
   * Whether any stage is currently being worked on (running / rolling back /
   * retrying). Used by the session manager to avoid reaping a project's agent
   * PTY while the pipeline is actively driving it — otherwise a long stage
   * whose terminal nobody is watching gets killed mid-work.
   */
  async function isProjectBusy(projectName, type = DEFAULT_TYPE) {
    try {
      const state = await loadPipeline(projectName, type);
      const t = getType(type);
      return t.stages.some((s) => {
        const st = state.stages[s]?.status;
        return (
          st === "running" || st === "rolling_back" || st === "retrying"
        );
      });
    } catch {
      return false;
    }
  }

  // ---- Public API ----

  async function getPipeline(projectName, type = DEFAULT_TYPE, agent = "claude") {
    return await reconcile(projectName, type, agent);
  }

  async function runPipeline(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude",
    options = {}
  ) {
    const state = await loadPipeline(projectName, type);
    // Record the agent used for this run; the whole pipeline (including later auto-
    // advance) pins it, avoiding session switches from poll requests' ?agent changing.
    state.agent = agent;
    const t = getType(type);
    const wasPaused = !!state.paused;

    const artifactSubdirPath = path.join(
      projectDir(workspaceRoot, projectName),
      getArtifactSubdir(type)
    );
    await fsp.mkdir(artifactSubdirPath, { recursive: true });

    state.paused = false;
    state.stopped = false;
    if (!wasPaused) {
      // Only a fresh run from an unpaused state clears the pause counter: so the
      // accumulated pausedDurationMs reflects only pauses within this run, avoiding
      // historical pause totals exceeding this run's length and zeroing the frontend
      // "total running time". Note: resuming while paused (wasPaused=true) or a
      // single-stage retry (runStage) does not clear it, preserving accumulated pauses.
      state.pausedDurationMs = 0;
      state.pausedAt = null;
    }
    updateReadyStatus(state, type);

    if (t.stages.includes("test")) {
      if (
        state.stages.test.status === "blocked" ||
        state.stages.test.status === "failed"
      ) {
        state.stages.test.retryCount = 0;
      }
    }

    if (t.stages.includes("refactor")) {
      if (state.stages.refactor.status === "retrying") {
        state.stages.refactor.status = "ready";
      }
    }

    if (wasPaused) {
      const interruptedStage = t.stages.find((s) => {
        const st = state.stages[s].status;
        return (
          st === "running" ||
          st === "rolling_back" ||
          st === "retrying" ||
          st === "paused"
        );
      });
      if (interruptedStage) {
        // Back to running: a resumed stage is actively being worked on again.
        state.stages[interruptedStage].status = "running";
        await savePipeline(projectName, state, type);
        if (typeof dispatch === "function") {
          const resumePrompt =
            typeof t.resumePromptBuilder === "function"
              ? t.resumePromptBuilder(projectDir(workspaceRoot, projectName), {
                  interruptedStage,
                })
              : `流水线已恢复。请继续上一次未完成的 Agent 子任务（阶段：` +
                `${interruptedStage}）。不需要重新开始，直接从中断处继续，` +
                `完成后仍以 <300 行精简回执返回。`;
          try {
            await dispatch(projectName, resumePrompt, agent);
          } catch (e) {
            state.stages[interruptedStage].error = `恢复调度失败: ${e.message}`;
            await savePipeline(projectName, state, type);
          }
        }
        return state;
      }
    }

    await savePipeline(projectName, state, type);
    // Fresh start: no stage has ever passed. Clear artifacts, snapshots,
    // and stage-status entries for all stages, then clear the agent context.
    // Otherwise we are continuing an existing run, so keep context and
    // artifacts intact.
    const hasPassedStage = t.stages.some((s) => state.stages[s].status === "passed");
    const isFreshStart = !hasPassedStage;
    if (isFreshStart) {
      await cleanupFromStage(projectName, state, t.stages[0], type);
      await deleteStageStatusFile(projectName, type);
      if (typeof dispatch === "function") {
        try {
          await dispatch(projectName, "/clear", agent);
          await new Promise((r) => setTimeout(r, 500));
        } catch {
          // ignore: clearing the context is best-effort only
        }
      }
    }
    return await autoAdvance(projectName, state, type, agent, {
      skipCleanup: !isFreshStart,
      review: options.review,
    });
  }

  async function pausePipeline(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude",
    options = {}
  ) {
    const state = await loadPipeline(projectName, type);
    const t = getType(type);
    state.paused = true;
    state.stopped = false;
    state.pausedAt = Date.now();
    await savePipeline(projectName, state, type);
    // silent is used for the auto-pause after an agent reconnect: the agent session
    // has just been rebuilt, so no interrupt should be sent (OpenCode's ESC in
    // particular would break the just-started session and swallow the resume prompt).
    if (!options.silent && typeof signal === "function") {
      try {
        await signal(projectName, "pause", state.agent || agent);
      } catch {
        /* ignore */
      }
    }
    // Mark the in-flight stage as paused so its status reflects reality
    // instead of staying "running" forever while the pipeline is paused.
    const interruptedStage = t.stages.find((s) => {
      const st = state.stages[s].status;
      return st === "running" || st === "rolling_back" || st === "retrying";
    });
    if (interruptedStage) {
      // Close the in-flight segment at the pause moment so the stage's displayed
      // duration freezes here; segments only count real running intervals, so the
      // paused interval is excluded (mirrors how runningMs excludes pauses).
      const st = state.stages[interruptedStage];
      if (Array.isArray(st.segments)) {
        const lastSeg = st.segments[st.segments.length - 1];
        if (lastSeg && !lastSeg.completedAt) {
          lastSeg.completedAt = new Date().toISOString();
        }
      }
      st.status = "paused";
      await savePipeline(projectName, state, type);
    }
    return state;
  }

  // Accumulate the paused interval into pausedDurationMs and clear pausedAt.
  // Called whenever a pause session ends (resume / stop / manual run).
  function accumulatePausedDuration(state) {
    if (state.pausedAt) {
      state.pausedDurationMs =
        (state.pausedDurationMs || 0) + (Date.now() - state.pausedAt);
      state.pausedAt = null;
    }
  }

  async function resumePipeline(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const state = await loadPipeline(projectName, type);
    const t = getType(type);
    accumulatePausedDuration(state);
    state.paused = false;
    state.stopped = false;

    // Resume never clears context or artifacts: we want to continue from where
    // the pipeline was paused.
    const interruptedStage = t.stages.find((s) => {
      const st = state.stages[s].status;
      return st === "running" || st === "rolling_back" || st === "retrying" || st === "paused";
    });
    if (interruptedStage) {
      const st = state.stages[interruptedStage];
      // Reopen a fresh running segment on resume so live timing continues from
      // here; the paused interval stays excluded (its segment was closed on pause).
      if (!Array.isArray(st.segments)) st.segments = [];
      const lastSeg = st.segments[st.segments.length - 1];
      if (!lastSeg || lastSeg.completedAt) {
        st.segments.push({ startedAt: new Date().toISOString() });
      }
      st.status = "running";
      await savePipeline(projectName, state, type);
      if (typeof dispatch === "function") {
        const resumePrompt =
          typeof t.resumePromptBuilder === "function"
            ? t.resumePromptBuilder(projectDir(workspaceRoot, projectName), {
                interruptedStage,
              })
            : `流水线已恢复。请继续上一次未完成的 Agent 子任务（阶段：` +
              `${interruptedStage}）。不需要重新开始，直接从中断处继续，` +
              `完成后仍以 <300 行精简回执返回。`;
        try {
          await dispatch(projectName, resumePrompt, state.agent || agent);
        } catch (e) {
          state.stages[interruptedStage].error = `恢复调度失败: ${e.message}`;
          await savePipeline(projectName, state, type);
        }
      }
      return state;
    }

    await savePipeline(projectName, state, type);
    return await autoAdvance(projectName, state, type, agent, { skipCleanup: true });
  }

  async function stopPipeline(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const state = await loadPipeline(projectName, type);
    const t = getType(type);
    accumulatePausedDuration(state);
    state.paused = false;
    state.stopped = true;
    // Stop counts as the end of a run: clear the accumulated running time; next run starts from 0.
    state.runningMs = 0;
    state.runStartTs = null;
    const reviewStages = new Set(Object.keys(t.reviewGates || {}));
    for (const s of t.stages) {
      state.stages[s] = {
        status: "pending",
        startedAt: null,
        completedAt: null,
        segments: [],
        error: null,
        retryCount: 0,
        review: reviewStages.has(s) ? false : true,
      };
    }
    updateReadyStatus(state, type);
    // Stop = terminate this run: orchestrated pipelines also delete the status file
    // (incl. checkpoint); the next run starts fresh via runPipeline, so the skill won't resume from old checkpoints.
    await deleteStageStatusFile(projectName, type);
    await savePipeline(projectName, state, type);
    if (typeof signal === "function") {
      try {
        await signal(projectName, "stop", state.agent || agent);
      } catch {
        /* ignore */
      }
    }
    return state;
  }

  async function resetPipeline(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const state = await loadPipeline(projectName, type);
    const t = getType(type);
    state.paused = false;
    state.stopped = false;
    state.pausedAt = null;
    state.pausedDurationMs = 0;
    state.runningMs = 0;
    state.runStartTs = null;
    const reviewStages = new Set(Object.keys(t.reviewGates || {}));
    for (const s of t.stages) {
      state.stages[s] = {
        status: "pending",
        startedAt: null,
        completedAt: null,
        segments: [],
        error: null,
        retryCount: 0,
        review: reviewStages.has(s) ? false : true,
      };
    }
    updateReadyStatus(state, type);
    // Reset = start completely over: orchestrated pipelines also delete the status
    // file (incl. checkpoint); the next run starts fresh from analysis.
    await deleteStageStatusFile(projectName, type);
    await savePipeline(projectName, state, type);
    if (typeof signal === "function") {
      try {
        await signal(projectName, "reset", state.agent || agent);
      } catch {
        /* ignore */
      }
    }
    return state;
  }

  async function runStage(
    projectName,
    stage,
    type = DEFAULT_TYPE,
    agent = "claude",
    options = {}
  ) {
    const t = getType(type);
    if (!t.stages.includes(stage)) {
      throw Object.assign(new Error(`未知阶段 ${stage}`), { status: 400 });
    }
    const state = await loadPipeline(projectName, type);
    state.agent = agent;
    const s = state.stages[stage];

    const runnableStatuses = ["pending", "ready", "failed", "passed", "running", "paused", "blocked"];
    // Any manual run/retry of a stage releases the pipeline's paused state
    if (state.paused) {
      accumulatePausedDuration(state);
      state.paused = false;
    }
    if (!runnableStatuses.includes(s.status)) {
      throw Object.assign(
        new Error(`阶段 ${stage} 当前状态为 ${s.status}，不允许手动运行`),
        { status: 409 }
      );
    }

    if (!prerequisitesMet(state, stage, type)) {
      const missing = (t.prerequisites[stage] || []).filter(
        (p) => state.stages[p].status !== "passed"
      );
      throw Object.assign(
        new Error(
          `阶段 ${stage} 的前置条件未满足: ${missing.join(", ")} 尚未通过`
        ),
        { status: 409 }
      );
    }

    if (s.status === "passed") {
      resetDownstream(state, stage, type);
    }

    const stageIndex = t.stages.indexOf(stage);
    for (let i = stageIndex + 1; i < t.stages.length; i++) {
      const ds = t.stages[i];
      const downstreamStage = state.stages[ds];
      if (downstreamStage.status !== "pending") {
        downstreamStage.status = "pending";
        downstreamStage.startedAt = null;
        downstreamStage.completedAt = null;
        downstreamStage.segments = [];
      }
    }

    if (
      stage === "refactor" &&
      t.stages.includes("test") &&
      state.stages.test.status === "failed"
    ) {
      state.stages.refactor.status = "retrying";
      state.stages.refactor.error = null;
    }

    // Manual run/retry always clears agent context and removes downstream
    // artifacts (and downstream snapshots/status entries). Resume is handled by
    // resumePipeline, which does neither.
    if (typeof dispatch === "function") {
      try {
        await dispatch(projectName, "/clear", agent);
        await new Promise((r) => setTimeout(r, 500));
      } catch {
        // ignore: clearing the context is best-effort only
      }
    }
    await cleanupFromStage(projectName, state, stage, type);

    return await dispatchStage(projectName, state, stage, type, agent, {
      skipCleanup: false,
      // Manual "re-run this stage" maps to the orchestration skill's --from <stage>
      // (re-run it and its downstream until convergence), injected by the prompt builder.
      from: stage,
      review: options.review,
    });
  }

  async function completeStageReview(
    projectName,
    stage,
    payload,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const t = getType(type);
    const gate = (t.reviewGates || {})[stage];
    if (!gate) {
      throw Object.assign(new Error(`阶段 ${stage} 没有配置审核门控`), {
        status: 400,
      });
    }

    const state = await loadPipeline(projectName, type);
    const s = state.stages[stage];
    if (s.status !== "waiting_review") {
      throw Object.assign(
        new Error(`${stage} 当前状态为 ${s.status}，不允许完成审核`),
        { status: 409 }
      );
    }

    const validator = validators[gate.validator];
    if (!validator) {
      throw Object.assign(new Error(`未知的审核校验器 ${gate.validator}`), {
        status: 500,
      });
    }

    const items = await validator({
      projectDir: projectDir(workspaceRoot, projectName),
      state,
      stage,
      payload,
    });

    // The review gate is satisfied (the work order is persisted by the validator).
    // Do NOT dispatch a resume here: in manual-review mode the review can be done
    // while the skill is still finishing stage 1 (the review unlocks as soon as the
    // work order exists), so dispatching now would race a still-busy agent. Stage 2
    // auto-starts from the orchestrated reconcile once analysis is passed AND at
    // least one item is reviewed (partial review; unreviewed items are ignored).
    s.review = true;
    s.completedAt = new Date().toISOString();
    s.error = null;

    if (!t.orchestrated) {
      // Non-orchestrated (e.g. heterogeneity): completing the review finishes the stage.
      s.status = "passed";
    } else {
      // Orchestrated (stateless): the review can be done while the skill is still
      // finishing stage 1. If analysis is already reported passed, mark it passed; if
      // the skill is still running, go back to running (review locked) — the reconcile
      // flips it to passed and auto-starts stage 2 once stage 1 completes.
      const pulse = await readRawPulse(projectName, type);
      const pulseStatus = pulse?.entries?.analysis?.status;
      if (pulseStatus === "passed") {
        s.status = "passed";
      } else if (pulseStatus === "running") {
        s.status = "running";
        delete s.completedAt;
      }
    }

    updateReadyStatus(state, type);
    await savePipeline(projectName, state, type);

    if (!t.orchestrated && !state.paused && state.autoAdvance) {
      return await autoAdvance(projectName, state, type, agent);
    }
    return state;
  }

  /**
   * Shared helper: auto-complete review for a stage by approving all items.
   * Reads the artifact, marks all items as reviewed with their original
   * verdict, and calls the validator.
   * Returns true if the review was completed successfully.
   */
  async function autoCompleteReview(projectName, state, stage, type = DEFAULT_TYPE) {
    const t = getType(type);
    const gate = (t.reviewGates || {})[stage];
    const s = state.stages[stage];
    if (!gate || !s || s.review) return false;

    const artifacts = t.artifacts[stage];
    if (!artifacts || artifacts.length === 0) return false;

    try {
      const artifactPath = artifactFilePath(
        projectDir(workspaceRoot, projectName),
        type,
        artifacts[0]
      );
      const raw = await fsp.readFile(artifactPath, "utf8");
      const artifactData = JSON.parse(raw);
      const items = Array.isArray(artifactData.items) ? artifactData.items : [];
      if (items.length === 0) return false;

      const reviewItems = items.map((item) => ({
        id: item.id,
        reviewed: true,
        decision: item.verdict,
        verdict: item.verdict,
        note: item.note || "",
      }));

      const validator = validators[gate.validator];
      if (validator) {
        await validator({
          projectDir: projectDir(workspaceRoot, projectName),
          state,
          stage,
          payload: { items: reviewItems },
        });
      }

      s.status = "passed";
      s.completedAt = new Date().toISOString();
      s.error = null;
      s.review = true;

      return true;
    } catch (e) {
      console.error(`[auto-review] failed to auto-review stage ${stage}:`, e.message);
      return false;
    }
  }

  // Read the stateless analysis work order review state in one shot:
  //   - exists:   the JSON has been generated and holds at least one item
  //   - reviewed: at least one non-delta item has been reviewed by a human
  // Both are derived from the file itself — the authoritative work order. With the
  // skill's JSON-freeze rule the file is never rewritten by the analysis sub-agent
  // after its first write, so this stays trustworthy; and if the work order is ever
  // genuinely regenerated (a real re-analysis), the reviewed marks disappear and the
  // review correctly re-surfaces for the new items.
  async function readAnalysisReviewState(projectName, type) {
    const subdir = getArtifactSubdir(type);
    const filePath = path.join(
      projectDir(workspaceRoot, projectName),
      subdir,
      "stateless-analysis-data.json"
    );
    try {
      const raw = await fsp.readFile(filePath, "utf8");
      const data = JSON.parse(raw);
      const items = Array.isArray(data.items) ? data.items : [];
      return {
        exists: items.length > 0,
        reviewed: items.some((it) => !it.is_delta && it.reviewed === true),
      };
    } catch {
      // Missing / unreadable analysis data: nothing to review yet.
      return { exists: false, reviewed: false };
    }
  }

  async function reconcileUnlocked(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const state = await loadPipeline(projectName, type);
    const t = getType(type);
    // Use the persisted agent to judge session idleness and advancement, avoiding mismatches between the request's ?agent and the running agent
    const effectiveAgent = state.agent || agent;
    const wasInvalidated = await invalidateChangedReview(projectName, state, type);
    let changed = wasInvalidated;

    // How long the agent must have been quiet before we treat it as settled
    // and safe to advance to the next stage. OpenCode's output is burstier
    // (it can go quiet for stretches while still working), so it needs a more
    // generous window than Claude Code.
    const SETTLE_MS = 5000;
    const idleMs =
      typeof getSessionIdleMs === "function"
        ? getSessionIdleMs(projectName, effectiveAgent)
        : Infinity;
    const settled = idleMs >= SETTLE_MS;

    // Orchestrated pipeline (stateless): the agent advances all stages autonomously
    // in one /stateless call; the backend doesn't dispatch per stage. Each reconcile
    // follows the status file — the single source of truth: stage entries (incl. the
    // agent resetting a passed stage to running on regression) sync to backend state,
    // mirroring "in progress" stages by the current_stage checkpoint. This alone lets
    // us jump between stages 3/4 or reflect the agent's real progress when nothing runs.
    if (t.orchestrated) {
      const pulse = await readRawPulse(projectName, type);
      // While paused, the pulse's "running" entries are stale (the agent is
      // stopped): syncing them would flip the paused stage back to "running" and
      // reopen its segment, restarting its timer on every page refresh. Freeze
      // stage state during a pause; resumePipeline restores "running" on resume.
      if (pulse && !state.paused) {
        // A convergence loop (round>0) means regression; otherwise it's a first run or a retry (round=0).
        const regression = (pulse.convergenceRound ?? 0) > 0;
        // The stateless skill (--review on) pauses after analysis for human review by
        // leaving pipeline.review=on and current_stage=analysis in the status file.
        // The review unlocks only once the work order JSON exists (not before), and
        // analysis stays waiting_review until a human has reviewed at least one item
        // (partial review; unreviewed items are ignored). Whether a review is done is
        // derived from the work order file — the authoritative source — which is safe
        // because the skill freezes the JSON after its first write (no sub-agent
        // rewrites it later to clobber the reviewed marks).
        let reviewState = { exists: false, reviewed: false };
        if (
          t.id === "stateless" &&
          pulse.review === "on" &&
          pulse.currentStage === "analysis"
        ) {
          reviewState = await readAnalysisReviewState(projectName, type);
        }
        for (const stage of t.stages) {
          const st = state.stages[stage];
          const entry = pulse.entries[stage];
          if (!st || !entry) continue;
          const raw = entry.status;
          if (
            !raw ||
            !["passed", "failed", "blocked", "running"].includes(raw)
          ) {
            continue;
          }
          // Two kinds of "multiple stages running at once":
          //  1) Convergence regression (round > 0): the agent resets refactor and test
          //     to running at once; refactor is the real regression target in progress
          //     → running; test hasn't started yet (waiting for regression) → regressing.
          //  2) Explicit retry (--from, round reset to 0): the agent resets the retry
          //     start and its downstream stages to running, but only the stage pointed
          //     to by current_stage truly runs → running; the rest are pending (not yet started).
          // This avoids multiple stages showing "running" on the page at the same time.
          // Regression detail: the skill keeps current_stage=test throughout the
          // convergence loop, so that shortcut alone would mislabel the waiting test
          // stage as "running" while the refactor regression is actually in progress.
          // While the regression refactor is up, any other stage the agent pre-marked
          // running is really waiting for re-verification → regressing (and closes
          // its run segment, so the waiting span is not counted as stage time).
          let target = raw;
          if (raw === "running") {
            const refactorActive =
              regression && pulse.entries.refactor?.status === "running";
            if (refactorActive && stage !== "refactor") {
              target = "regressing";
            } else if (
              stage === pulse.currentStage ||
              (regression && stage === "refactor")
            ) {
              target = "running";
            } else {
              target = regression ? "regressing" : "pending";
            }
          }
          // Review unlock (manual-review mode only, pulse.review=on): as long as no
          // human has reviewed anything yet, surface the analysis stage as
          // waiting_review so the UI unlocks the review editor — both while the skill
          // is still finishing stage 1 (raw=running) and after it has passed
          // (raw=passed). Once at least one item is reviewed, the stage reflects the
          // real state: running while the skill still works (review locked), or passed
          // (auto-advance) once stage 1 completes. Gated on pulse.review=on so auto
          // review mode never routes through waiting_review.
          if (
            stage === "analysis" &&
            pulse.review === "on" &&
            pulse.currentStage === "analysis" &&
            reviewState.exists &&
            !reviewState.reviewed
          ) {
            target = "waiting_review";
          }
          // Time semantics: retry (re-run) and regression are two different flows —
          //  - Retry (round=0): re-running is a fresh start; a running stage resets
          //    startedAt; downstream stages reset to pending haven't started, clear times.
          //  - Regression (round>0): not a re-run; startedAt keeps the first start and
          //    isn't reset; regressing (waiting) time isn't counted as waiting, and the
          //    real regression run (running) time accumulates from the first start
          //    (frontend duration = startedAt → completedAt, no exact wait deduction).
          const wasRunning = st.status === "running";
          if (st.status === target) {
            // Status unchanged: only backfill startedAt for existing data that is
            // "running or terminal" but lacks it (regressing / pending stay empty).
            if (
              !st.startedAt &&
              (target === "running" ||
                target === "passed" ||
                target === "failed" ||
                target === "blocked")
            ) {
              st.startedAt = entry.startedAt || new Date().toISOString();
              changed = true;
            }
            // A stage that stays "running" but has no open segment (e.g. resumed
            // after a pause closed it, or a server restart mid-run) reopens one so
            // live timing continues; the next run leaves the segment open, so this
            // only fires once.
            if (
              target === "running" &&
              (!Array.isArray(st.segments) ||
                st.segments.length === 0 ||
                st.segments[st.segments.length - 1].completedAt)
            ) {
              if (!Array.isArray(st.segments)) st.segments = [];
              st.segments.push({ startedAt: new Date().toISOString() });
              changed = true;
            }
            continue;
          }
          st.status = target;
          // Entering the review pause means the review is not done yet.
          if (target === "waiting_review") st.review = false;
          // Maintain the real running segments: only "running" intervals count towards
          // the stage's time; regressing (waiting for verification) / pending (not yet
          // started) produce no segments, so the frontend can sum segment durations for
          // exact display (regression waiting no longer overlaps into stages 3/4).
          const nowIso = new Date().toISOString();
          if (!Array.isArray(st.segments)) st.segments = [];
          const lastSeg = st.segments[st.segments.length - 1];
          if (target === "running") {
            // Entering/re-entering running: open a new segment when the last one is closed (or none exists).
            if (!lastSeg || lastSeg.completedAt) {
              st.segments.push({ startedAt: nowIso });
            }
            // A re-run of the stage: any previous auto-resume flag is stale.
            delete st.resumeDispatchedAt;
          } else if (wasRunning && !(target === "waiting_review" && raw === "running")) {
            // Leaving the running state (terminal / waiting for regression / reset):
            // close the current segment. Exception: when the review is unlocked while
            // the skill is STILL running stage 1 (target=waiting_review, raw=running),
            // keep the segment open so the duration keeps counting live; it closes
            // once the skill actually finishes stage 1 (see the close-on-passed block).
            if (lastSeg && !lastSeg.completedAt) {
              lastSeg.completedAt = nowIso;
            }
          }
          if (target === "pending") {
            // Reset to pending: not started this round, so clear the segments.
            st.segments = [];
            delete st.resumeDispatchedAt;
          }
          if (target === "running") {
            // Regression keeps the first-run start (not a re-run); retry/first run takes this round's start.
            st.startedAt =
              regression && st.startedAt
                ? st.startedAt
                : entry.startedAt || new Date().toISOString();
            delete st.completedAt;
            st.error = null;
          } else if (target === "regressing") {
            // Regression waiting for verification: keep startedAt (first start time),
            // and since this round isn't finished, clear completedAt.
            if (!st.startedAt) {
              st.startedAt = entry.startedAt || new Date().toISOString();
            }
            delete st.completedAt;
            st.error = null;
          } else if (target === "pending") {
            // Reset to pending: not started this round, so clear the start and end times.
            delete st.startedAt;
            delete st.completedAt;
            st.error = null;
          } else {
            // Terminal state: completedAt is set to now; a missing startedAt falls back
            // to the entry start time or completion time (orchestrated stages may be terminal directly).
            st.completedAt = new Date().toISOString();
            if (!st.startedAt) {
              st.startedAt = entry.startedAt || st.completedAt;
            }
            st.error = null;
          }
          changed = true;
        }
        // While the analysis review is pending, keep downstream stages from looking
        // ready (their prerequisite is the reviewed analysis). updateReadyStatus only
        // promotes pending→ready and never demotes, so do it here explicitly.
        if (state.stages.analysis?.status === "waiting_review") {
          for (const ds of t.stages) {
            if (ds === "analysis") continue;
            const dst = state.stages[ds];
            if (dst && dst.status === "ready") {
              dst.status = "pending";
              changed = true;
            }
          }
        }
        const currentStage = pulse.currentStage;
        if (currentStage) {
          const cs = state.stages[currentStage];
          if (
            cs &&
            cs.status !== "passed" &&
            cs.status !== "running" &&
            // A stage waiting for human review must stay paused on that state,
            // not be force-flipped to running by the checkpoint sync.
            cs.status !== "waiting_review" &&
            // A regressing stage is waiting for the regression refactor to finish,
            // not actually running; the checkpoint (current_stage stays "test"
            // through the whole convergence loop) must not flip it back to running.
            cs.status !== "regressing" &&
            cs.status !== "failed" &&
            cs.status !== "blocked"
          ) {
            cs.status = "running";
            // Checkpoint stage enters running: open a new segment (for precise frontend timing).
            if (!Array.isArray(cs.segments)) cs.segments = [];
            const lastCs = cs.segments[cs.segments.length - 1];
            if (!lastCs || lastCs.completedAt) {
              cs.segments.push({ startedAt: new Date().toISOString() });
            }
            // Regression (round>0) keeps the first-run start; retry/start takes the current time as start.
            if (!regression || !cs.startedAt) {
              cs.startedAt = new Date().toISOString();
            }
            delete cs.completedAt;
            changed = true;
          }
        }
        // Manual-review auto-start: once the skill has finished stage 1 (analysis
        // marked passed in the status file) and a human has reviewed at least one
        // item (per the work order file), resume the skill so stage 2 starts
        // automatically. The review may have been completed while the skill was still
        // finishing stage 1 (the review unlocks as soon as the work order exists).
        // Timestamp-backed off; a re-dispatch is only attempted when the agent is
        // idle (or its session is gone): a busy agent is still processing the resume
        // (loading the skill / starting the testgen sub-agent), and re-sending would
        // interrupt it and keep stage 2 stuck at "ready" while prompts pile up.
        const AUTO_RESUME_RETRY_MS = 20000;
        const lastResumeTs = state.stages.analysis?.resumeDispatchedAt || 0;
        if (
          t.id === "stateless" &&
          pulse.review === "on" &&
          pulse.currentStage === "analysis" &&
          pulse.entries.analysis?.status === "passed" &&
          reviewState.reviewed &&
          state.stages.analysis?.status === "passed" &&
          Date.now() - lastResumeTs > AUTO_RESUME_RETRY_MS &&
          settled
        ) {
          if (typeof dispatch === "function") {
            const resumePrompt =
              typeof t.resumePromptBuilder === "function"
                ? t.resumePromptBuilder(
                    projectDir(workspaceRoot, projectName),
                    { interruptedStage: "analysis" }
                  )
                : `流水线已恢复。请继续流水线。`;
            // Record the attempt before dispatching so a failed / ineffective
            // dispatch backs off instead of hammering the agent on every reconcile.
            state.stages.analysis.resumeDispatchedAt = Date.now();
            changed = true;
            try {
              await dispatch(projectName, resumePrompt, state.agent || agent);
            } catch {
              // keep the back-off timestamp; a later reconcile retries after the interval
            }
          }
        }
        // Once the skill finishes stage 1 (analysis marked passed in the pulse), close
        // any open analysis segment so the duration freezes at the end of the run (the
        // wait for review is idle time, not running time). Covers the case where the
        // review was unlocked early while the skill was still running and the analysis
        // stage already sits in waiting_review (the loop's early-exit skips its segment
        // close in that path).
        if (
          t.id === "stateless" &&
          pulse.entries.analysis?.status === "passed"
        ) {
          const aSegs = state.stages.analysis?.segments;
          if (Array.isArray(aSegs) && aSegs.length) {
            const lastA = aSegs[aSegs.length - 1];
            if (lastA && !lastA.completedAt) {
              lastA.completedAt = new Date().toISOString();
              changed = true;
            }
          }
        }
      }
    }

    for (const stage of t.stages) {
      const s = state.stages[stage];
      // Artifact mtime is tracked while the stage runs AND while it is paused on
      // waiting_review: the agent may still write the artifact after the review
      // gate unlocks (review-gate correction, report rendering, sub-agent wrap-up),
      // and the detail view must refresh for those writes too.
      const trackArtifact =
        s.status === "running" || s.status === "waiting_review";
      if (!trackArtifact) continue;

      // Prefer an explicit done marker in the shared stage-status file. This
      // avoids the race where an agent has written the stage artifact but is
      // still doing follow-up work and has gone quiet for a few seconds.
      let stageResult =
        s.status === "running"
          ? await readStageStatus(projectName, stage, s, type)
          : null;
      if (!stageResult) {
        // Notify the frontend when the artifact changes so it can refresh the
        // detail view without polling.
        const artifactMtime = await getArtifactMtime(projectName, stage, type);
        if (artifactMtime && artifactMtime !== s.artifactMtime) {
          s.artifactMtime = artifactMtime;
          changed = true;
        }

        // A waiting_review stage never advances through artifact heuristics;
        // only the review submission (completeStageReview) moves it forward.
        if (s.status === "waiting_review") continue;

        // For agents that only trust the explicit stage-status file
        // (currently OpenCode / Qwen Code), the artifact alone is not
        // sufficient — the agent must explicitly mark the stage as done in
        // stateless-pipeline-status.json. Orchestrated pipelines likewise trust only
        // the status file's explicit markers: the agent advances in one call, and stage completion is unambiguous.
        if (t.orchestrated || statusFileOnlyAgents.has(effectiveAgent)) {
          continue;
        }

        const exists = await artifactExists(projectName, stage, type);
        if (!exists) continue;
        if (!settled) continue;
        const artifactStatus = await readArtifactStatus(
          projectName,
          stage,
          s,
          type
        );
        if (!artifactStatus) continue;
        stageResult = {
          status: artifactStatus,
          completedAt: new Date().toISOString(),
        };
      } else if (!t.orchestrated && !settled) {
        // The agent wrote its explicit done marker but is still producing
        // trailing output (final receipt / summary). Treating the stage as
        // complete and dispatching the next stage now would write the next
        // prompt into that output and it would be swallowed — the next stage
        // shows "running" but the agent never receives the prompt. Wait until
        // the agent has gone quiet before advancing. (Orchestrated backends don't
        // dispatch the next stage, and self-driven agents usually have no inter-stage silence, so this gate is skipped.)
        continue;
      }

      const { status: artifactStatus, completedAt } = stageResult;

      if (artifactStatus === "passed") {
        const gate = (t.reviewGates || {})[stage];
        if (gate && !s.review) {
          if (state.autoReview) {
            // Auto-review enabled: automatically approve all items
            const reviewed = await autoCompleteReview(projectName, state, stage, type);
            if (reviewed) {
              s.completedAt = completedAt;
              changed = true;
            } else {
              s.status = "waiting_review";
              s.completedAt = completedAt;
              s.error = null;
            }
          } else {
            s.status = "waiting_review";
            s.completedAt = completedAt;
            s.error = null;
          }
        } else {
          s.status = "passed";
          s.completedAt = completedAt;
          s.error = null;
        }
        changed = true;
      } else if (artifactStatus === "failed") {
        s.completedAt = completedAt;
        s.retryCount = (s.retryCount || 0) + 1;
        s.status = "failed";
        if (stage === "test") {
          s.error = "改造后分析发现新增风险或残留问题；需人工确认是否回滚或调整方案";
        } else {
          s.error = `阶段 ${stage} 执行失败（产物指示失败）`;
        }
        changed = true;
      } else if (artifactStatus === "blocked") {
        s.status = "blocked";
        s.completedAt = completedAt;
        s.error = `阶段 ${stage} 产物指示 blocked，需要人工处理`;
        changed = true;
      } else {
        s.status = "passed";
        s.completedAt = completedAt;
        s.error = null;
        changed = true;
      }
    }

    if (!changed) {
      delete state.review;
      return state;
    }

    updateReadyStatus(state, type);
    await savePipeline(projectName, state, type);

    if (!state.paused && state.autoAdvance) {
      // Auto-advancing a ready stage is equivalent to running it fresh, so let
      // dispatchStage clean up downstream artifacts by default.
      const result = await autoAdvance(projectName, state, type, agent);
      if (result) delete result.review;
      return result;
    }
    delete state.review;
    return state;
  }

  // reconcile for the same pipeline must not run concurrently (foreground polling and
  // background auto-advance may trigger at once); otherwise two reconciles each read
  // and advance their own state, double-dispatching the next prompt and making the agent
  // repeat work. In-flight tasks are skipped and converge next round (reconcile is idempotent).
  const reconcileLocks = new Set();
  async function reconcile(
    projectName,
    type = DEFAULT_TYPE,
    agent = "claude"
  ) {
    const lockKey = `${projectName}::${type}`;
    if (reconcileLocks.has(lockKey)) return loadPipeline(projectName, type);
    reconcileLocks.add(lockKey);
    try {
      return await reconcileUnlocked(projectName, type, agent);
    } finally {
      reconcileLocks.delete(lockKey);
    }
  }

  /** Whether the pipeline needs background reconcile: not paused/stopped, with a stage running or auto-advanceable. */
  function isActivePipeline(state) {
    if (!state || state.paused || state.stopped) return false;
    const t = getType(state.type);
    const stages = state.stages || {};
    for (const s of t.stages) {
      const st = stages[s];
      if (!st) continue;
      if (
        st.status === "running" ||
        st.status === "regressing" ||
        st.status === "rolling_back" ||
        st.status === "retrying"
      ) {
        return true;
      }
      if (st.status === "ready" && state.autoAdvance !== false) return true;
      if (st.status === "waiting_review" && state.autoReview) return true;
    }
    return false;
  }

  /**
   * Background auto-advance: periodically reconcile all active pipelines regardless
   * of whether the frontend is on the pipeline page, so a running pipeline keeps
   * finishing its current stage, entering the next one, and dispatching prompts even
   * after the page is left (or the browser closed). Previously reconcile was only
   * triggered by frontend polling, so pipelines stalled until the user returned to
   * the page. Returns a stop function.
   */
  function startAutoReconcile(intervalMs = 2000) {
    let ticking = false;
    const tick = async () => {
      for (const type of BUILTIN_TYPES.map((t) => t.id)) {
        const typeDir = path.join(stateRoot, type);
        let entries;
        try {
          entries = await fsp.readdir(typeDir, { withFileTypes: true });
        } catch {
          continue; // this type has no pipeline state yet
        }
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const projectName = ent.name;
          let raw;
          try {
            raw = await fsp.readFile(
              path.join(typeDir, projectName, "pipeline.json"),
              "utf8"
            );
          } catch {
            continue;
          }
          let state;
          try {
            state = JSON.parse(raw);
          } catch {
            continue;
          }
          if (!isActivePipeline(state)) continue;
          try {
            await reconcile(projectName, type, resolveAgent(state.agent));
          } catch (e) {
            console.warn(
              `[pipeline] 后台推进失败 ${projectName}/${type}: ${e.message}`
            );
          }
        }
      }
    };
    const timer = setInterval(async () => {
      if (ticking) return; // skip if the previous round hasn't finished, to avoid setInterval overlap
      ticking = true;
      try {
        await tick();
      } finally {
        ticking = false;
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }

  async function setAutoReview(
    projectName,
    enabled,
    type = DEFAULT_TYPE
  ) {
    const state = await loadPipeline(projectName, type);
    state.autoReview = enabled;
    await savePipeline(projectName, state, type);
    return state;
  }

  return {
    getPipeline,
    runPipeline,
    pausePipeline,
    resumePipeline,
    stopPipeline,
    resetPipeline,
    runStage,
    completeStageReview,
    reconcile,
    isProjectBusy,
    setAutoReview,
    startAutoReconcile,
  };
}

// ---------------------------------------------------------------------------
// Pipeline status computation + HTTP route registration
// ---------------------------------------------------------------------------

// Aggregate a pipeline.json state into a single UI status id (English).
// `stateRoot` is the directory that holds per-type per-project pipeline
// state (see PIPELINE_STATE_ROOT in index.js). Possible values match the
// client-side status badge mapping in web/src/App.jsx.
export function computePipelineStatus(projectName, type = DEFAULT_TYPE, stateRoot) {
  const typeMeta = getPipelineType(type);
  if (!typeMeta) return "pending";
  const file = path.join(
    stateRoot,
    type,
    safeProjectName(projectName),
    "pipeline.json"
  );
  let rawState;
  try {
    rawState = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return "pending";
  }
  const stagesState = rawState?.stages || {};
  const stages = typeMeta.stages;
  const completedCount = stages.filter(
    (s) => stagesState[s]?.status === "passed"
  ).length;
  const anyRunning = stages.some((s) =>
    ["running", "rolling_back", "retrying"].includes(stagesState[s]?.status)
  );
  const anyFailed = stages.some((s) =>
    ["failed", "blocked"].includes(stagesState[s]?.status)
  );
  const anyWaitingReview = stages.some(
    (s) => stagesState[s]?.status === "waiting_review"
  );
  const isPaused = !!rawState?.paused;

  if (isPaused) return "paused";
  if (anyFailed) return "failed";
  if (anyWaitingReview) return "waiting-review";
  if (anyRunning || (completedCount > 0 && completedCount < stages.length)) {
    return "running";
  }
  if (completedCount === stages.length) return "completed";
  return "pending";
}

/**
 * Count passed stages for a pipeline's on-disk state (0/total when the
 * pipeline has not started or its state file cannot be read). Consumed by
 * the project list so cards can render per-stage progress dots. Each stage
 * entry carries its live status (pending when missing) so the frontend can
 * show a detailed tooltip per dot.
 */
export function pipelineStageProgress(projectName, type = DEFAULT_TYPE, stateRoot) {
  const typeMeta = getPipelineType(type);
  if (!typeMeta) return { done: 0, total: 0, stages: [], elapsedMs: 0 };
  const file = path.join(
    stateRoot,
    type,
    safeProjectName(projectName),
    "pipeline.json"
  );
  const total = typeMeta.stages.length;
  try {
    const rawState = JSON.parse(fs.readFileSync(file, "utf8"));
    const stagesState = rawState?.stages || {};
    const stages = typeMeta.stages.map((key) => ({
      key,
      status: stagesState[key]?.status || "pending",
    }));
    const done = stages.filter((s) => s.status === "passed").length;
    // Real accumulated running time (ms): runningMs + the live segment since
    // runStartTs while a stage is active, mirroring syncRunningAccumulator so
    // paused/stopped idle gaps are never counted. (The active-status set is
    // inlined here: isStageActive lives inside the manager factory, which is
    // out of scope for this module-level helper.)
    let elapsedMs = 0;
    if (rawState) {
      const active = new Set(["running", "retrying", "rolling_back"]);
      const anyActive = Object.values(stagesState).some(
        (st) => st && active.has(st.status)
      );
      elapsedMs = Math.max(
        0,
        (rawState.runningMs || 0) +
          (anyActive && rawState.runStartTs
            ? Date.now() - Date.parse(rawState.runStartTs)
            : 0)
      );
    }
    return { done, total, stages, elapsedMs };
  } catch {
    return { done: 0, total, stages: [], elapsedMs: 0 };
  }
}

// Register the transformation-type-aware pipeline + artifact HTTP routes.
// `pipelineManager` comes from createPipelineManager(); `projectPath` maps a
// project name to its absolute workspace path.
export function registerPipelineRoutes(app, { pipelineManager, projectPath }) {
  function pipelineError(res, error) {
    const status = Number(error.status) || 500;
    res.status(status).json({ error: error.message || String(error) });
  }

  function getAgent(req) {
    const agent = typeof req.query.agent === "string" ? req.query.agent.trim() : "";
    return resolveAgent(agent);
  }

  function getAllowedArtifactFiles() {
    return getAllArtifactFiles();
  }

  // Read arbitrary artifact file inside a project (whitelist by filename).
  // The whitelist is dynamically derived from the pipeline registry so that
  // newly registered transformation types do not need to be manually added here.
  app.get("/api/projects/:name/artifact/:file", async (req, res) => {
    try {
      const { name, file } = req.params;
      if (!getAllowedArtifactFiles().has(file))
        return res.status(400).json({ error: "file not allowed" });
      const f = path.join(projectPath(name), getArtifactSubdirForFile(file), file);
      if (!fs.existsSync(f)) return res.status(404).json({ error: "not found" });
      const content = await fsp.readFile(f, "utf8");
      let ctype;
      if (file.endsWith(".html")) ctype = "text/html";
      else if (file.endsWith(".log")) ctype = "text/plain";
      else ctype = "application/json";
      res.type(ctype).send(content);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/projects/:name/artifact/:file", async (req, res) => {
    try {
      const { name, file } = req.params;
      if (!getAllowedArtifactFiles().has(file))
        return res.status(400).json({ error: "file not allowed" });
      const artifactDir = path.join(projectPath(name), getArtifactSubdirForFile(file));
      await fsp.mkdir(artifactDir, { recursive: true });
      const f = path.join(artifactDir, file);
      const content = typeof req.body === "string" ? req.body : req.body?.content;
      if (typeof content !== "string")
        return res.status(400).json({ error: "content required" });
      await fsp.writeFile(f, content, "utf8");
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Transformation-type-aware pipeline routes.
  app.get("/api/projects/:name/pipeline-types", async (_req, res) => {
    try {
      res.json(listPipelineTypes());
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.get("/api/projects/:name/pipelines/:type", async (req, res) => {
    try {
      res.json(await pipelineManager.getPipeline(req.params.name, req.params.type, getAgent(req)));
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/run", async (req, res) => {
    try {
      res.json(
        await pipelineManager.runPipeline(
          req.params.name,
          req.params.type,
          getAgent(req),
          { review: req.query.review }
        )
      );
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/pause", async (req, res) => {
    try {
      res.json(await pipelineManager.pausePipeline(req.params.name, req.params.type, getAgent(req), { silent: req.query.silent === "1" }));
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/resume", async (req, res) => {
    try {
      res.json(await pipelineManager.resumePipeline(req.params.name, req.params.type, getAgent(req)));
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/stop", async (req, res) => {
    try {
      res.json(await pipelineManager.stopPipeline(req.params.name, req.params.type, getAgent(req)));
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/reset", async (req, res) => {
    try {
      res.json(await pipelineManager.resetPipeline(req.params.name, req.params.type, getAgent(req)));
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/stages/:stage/run", async (req, res) => {
    try {
      res.json(
        await pipelineManager.runStage(
          req.params.name,
          req.params.stage,
          req.params.type,
          getAgent(req),
          { review: req.query.review }
        )
      );
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/stages/:stage/complete-review", async (req, res) => {
    try {
      res.json(
        await pipelineManager.completeStageReview(
          req.params.name,
          req.params.stage,
          req.body || {},
          req.params.type,
          getAgent(req)
        )
      );
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/auto-review", async (req, res) => {
    try {
      const enabled = req.body && typeof req.body.enabled === "boolean" ? req.body.enabled : true;
      res.json(
        await pipelineManager.setAutoReview(req.params.name, enabled, req.params.type)
      );
    } catch (e) {
      pipelineError(res, e);
    }
  });

  // Read all artifact files declared for a pipeline stage in a single request.
  // Missing files are returned as null instead of 404 so the stage detail UI
  // can render gracefully before the stage has produced any output.
  app.get("/api/projects/:name/pipelines/:type/stages/:stage/artifacts", async (req, res) => {
    try {
      const { name, type, stage } = req.params;
      const files = getStageArtifactFiles(type, stage);
      const dir = path.join(projectPath(name), getPipelineType(type).artifactSubdir || ".");
      const result = {};
      for (const f of files) {
        const p = path.join(dir, f);
        try {
          result[f] = await fsp.readFile(p, "utf8");
        } catch {
          result[f] = null;
        }
      }
      res.json(result);
    } catch (e) {
      pipelineError(res, e);
    }
  });

  app.post("/api/projects/:name/pipelines/:type/reconcile", async (req, res) => {
    try {
      res.json(await pipelineManager.reconcile(req.params.name, req.params.type, getAgent(req)));
    } catch (e) {
      pipelineError(res, e);
    }
  });
}