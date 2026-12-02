import { authFetch, withToken } from "./auth.js";

const BASE = "";

async function jfetch(url, opts = {}) {
  const res = await authFetch(BASE + url, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("application/json") ? res.json() : res.text();
}

// Whether the backend requires a login. The endpoint itself is public.
export const authStatus = () => jfetch("/api/auth-status");

function agentQuery(agent) {
  const a = typeof agent === "string" ? agent.trim() : "";
  return a ? `?agent=${encodeURIComponent(a)}` : "";
}

// (project, path, version) -> Promise for getGitDiff reuse. Unlike a plain
// in-flight merge, a settled result stays cached so two *serial* callers for
// the same file (e.g. the diff panel effect and the gutter-baseline effect,
// which run at different lifecycles) still share a single network request.
// `version` must be the caller's reloadKey, which only bumps on save / refresh
// — the moments the data on disk can actually change — so the entry self-
// invalidates. Rejections are dropped from the cache so the next caller
// retries. Without a version (callers that have no reloadKey) this degrades to
// merging only in-flight duplicates. Cap the size to avoid unbounded growth.
const gitDiffCache = new Map();
const GIT_DIFF_CACHE_MAX = 200;

export const api = {
  listProjects: (typeMap = {}) => {
    const qs = new URLSearchParams();
    if (typeMap && Object.keys(typeMap).length > 0) {
      qs.set("types", JSON.stringify(typeMap));
    }
    return jfetch(`/api/projects${qs.toString() ? `?${qs.toString()}` : ""}`);
  },
  importLocal: (name, path) =>
    jfetch("/api/projects/local", {
      method: "POST",
      body: JSON.stringify({ name, path }),
    }),
  importGit: (name, url, branch) =>
    jfetch("/api/projects/git", {
      method: "POST",
      body: JSON.stringify({ name, url, branch }),
    }),
  cancelGitJob: (jobId) =>
    jfetch(`/api/git-jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" }),
  // EventSource cannot set an Authorization header, so the token rides along
  // as a query parameter in authenticated mode.
  gitJobEventsUrl: (jobId) =>
    withToken(`/api/git-jobs/${encodeURIComponent(jobId)}/events`),
  importZip: async (name, file) => {
    const form = new FormData();
    if (name) form.append("name", name);
    form.append("file", file);
    const res = await authFetch("/api/projects/zip", { method: "POST", body: form });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  },
  removeProject: (name) =>
    jfetch(`/api/projects/${encodeURIComponent(name)}`, { method: "DELETE" }),
  getArtifact: (name, file) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/artifact/${encodeURIComponent(
        file
      )}`
    ),
  saveArtifact: (name, file, content) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/artifact/${encodeURIComponent(
        file
      )}`,
      { method: "PUT", body: JSON.stringify({ content }) }
    ),
  getSource: (name, filePath, from, to, context = 5, whole = false) => {
    const q = new URLSearchParams({
      path: filePath,
      from: String(from ?? 1),
      to: String(to ?? from ?? 1),
      context: String(context),
    });
    if (whole) q.set("whole", "1");
    return jfetch(
      `/api/projects/${encodeURIComponent(name)}/source?${q.toString()}`
    );
  },
  saveSource: (name, filePath, content) =>
    jfetch(
      `/api/projects/${encodeURIComponent(
        name
      )}/source?path=${encodeURIComponent(filePath)}`,
      { method: "PUT", body: JSON.stringify({ content }) }
    ),
  getTree: (name, dirPath = "") => {
    const q = new URLSearchParams();
    if (dirPath) q.set("path", dirPath);
    const qs = q.toString();
    return jfetch(
      `/api/projects/${encodeURIComponent(name)}/tree${qs ? `?${qs}` : ""}`
    );
  },
  // File-system operations for the source-browser context menu. `type` is
  // "file" | "dir"; content is only used when creating a file.
  fsCreate: (name, path, type, content = "") =>
    jfetch(`/api/projects/${encodeURIComponent(name)}/fs`, {
      method: "POST",
      body: JSON.stringify({ path, type, content }),
    }),
  fsRename: (name, from, to) =>
    jfetch(`/api/projects/${encodeURIComponent(name)}/fs`, {
      method: "PUT",
      body: JSON.stringify({ from, to }),
    }),
  fsDelete: (name, path) =>
    jfetch(
      `/api/projects/${encodeURIComponent(
        name
      )}/fs?path=${encodeURIComponent(path)}`,
      { method: "DELETE" }
    ),
  // URL for a file/folder download (streams a single file, or zips a folder).
  // Used directly with fetch + blob since the payload is binary.
  downloadUrl: (name, path) => {
    const q = path
      ? `?path=${encodeURIComponent(path)}`
      : "";
    return withToken(`/api/projects/${encodeURIComponent(name)}/zip${q}`);
  },
  getGitStatus: (name) =>
    jfetch(`/api/projects/${encodeURIComponent(name)}/git-status`),
  getRefactorDiffStats: (name) =>
    jfetch(`/api/projects/${encodeURIComponent(name)}/refactor-diff-stats`),
  getGitDiff: (name, filePath, version) => {
    const q = new URLSearchParams({ path: filePath });
    const url = `/api/projects/${encodeURIComponent(name)}/git-diff?${q.toString()}`;
    // Versioned callers (the SourceBrowser effect pairing) may call with the
    // same file twice in *series* rather than in parallel — the diff panel
    // fires on mount while the gutter-baseline effect waits for the file
    // content (`view`) to load, letting the first request settle in between.
    // Keep the settled result around so both share one network request; the
    // version is the reloadKey, which only bumps on save/refresh, so the entry
    // self-invalidates when the data can change.
    if (version) {
      const key = `${name}\u0000${filePath}\u0000${version}`;
      const cached = gitDiffCache.get(key);
      if (cached) return cached;
      if (gitDiffCache.size >= GIT_DIFF_CACHE_MAX) {
        gitDiffCache.delete(gitDiffCache.keys().next().value); // FIFO eviction
      }
      const p = jfetch(url);
      gitDiffCache.set(key, p);
      // Drop failures so a transient error doesn't poison the whole version;
      // the next caller will simply retry the request.
      p.catch(() => {
        if (gitDiffCache.get(key) === p) gitDiffCache.delete(key);
      });
      return p;
    }
    // Unversioned callers (no reloadKey, e.g. pipeline stats): merge only
    // concurrent in-flight duplicates and release once the request settles.
    const inflightKey = `${name}\u0000${filePath}\u0000`;
    const inflight = gitDiffCache.get(inflightKey);
    if (inflight) return inflight;
    const p = jfetch(url);
    gitDiffCache.set(inflightKey, p);
    const release = () => {
      if (gitDiffCache.get(inflightKey) === p) gitDiffCache.delete(inflightKey);
    };
    // Observe both outcomes (a bare .finally() would propagate the rejection to
    // a derived promise nobody awaits, triggering an unhandled-rejection log).
    p.then(release, release);
    return p;
  },
  // Drop every cached git-diff entry for (project, path). Called whenever the
  // file is (re)opened: the versioned cache only self-invalidates on reloadKey
  // bumps (save/refresh), but the worktree can change underneath us at any
  // time (external writers, e.g. a pipeline stage modifying the repo), so a
  // re-open must always refetch the current state.
  gitDiffInvalidate: (name, filePath) => {
    const prefix = `${name}\u0000${filePath}\u0000`;
    for (const key of gitDiffCache.keys()) {
      if (key.startsWith(prefix)) gitDiffCache.delete(key);
    }
  },
  fsList: (dirPath) => {
    const q = new URLSearchParams();
    if (dirPath) q.set("path", dirPath);
    const qs = q.toString();
    return jfetch(`/api/fs/list${qs ? `?${qs}` : ""}`);
  },
  listAgents: () => jfetch("/api/agents"),
  killSession: (name, agent) => {
    const q = new URLSearchParams();
    if (agent) q.set("agent", agent);
    const qs = q.toString();
    return jfetch(
      `/api/sessions/${encodeURIComponent(name)}${qs ? `?${qs}` : ""}`,
      { method: "DELETE" }
    );
  },
  getConfig: () => jfetch("/api/config"),
  updateConfig: (patch) =>
    jfetch("/api/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  testAnthropic: (payload = {}) =>
    jfetch("/api/config/test-anthropic", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  testOpenai: (payload = {}) =>
    jfetch("/api/config/test-openai", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listSkills: () => jfetch("/api/skills"),
  createSkill: ({ id, description, instructions }) =>
    jfetch("/api/skills", {
      method: "POST",
      body: JSON.stringify({ id, description, instructions }),
    }),
  updateSkill: (id, { description, instructions }) =>
    jfetch(`/api/skills/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ description, instructions }),
    }),
  deleteSkill: (id) =>
    jfetch(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),
  uploadSkill: async (file, name) => {
    const form = new FormData();
    if (name) form.append("name", name);
    form.append("file", file);
    const res = await authFetch("/api/skills/parse", { method: "POST", body: form });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  },
  // ---- Pipeline ----
  getPipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}` + agentQuery(agent)
    ),
  runPipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/run` + agentQuery(agent),
      { method: "POST" }
    ),
  pausePipeline: (name, type, agent, opts = {}) => {
    const q = new URLSearchParams();
    if (agent) q.set("agent", agent);
    if (opts.silent) q.set("silent", "1");
    const qs = q.toString();
    return jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/pause${qs ? `?${qs}` : ""}`,
      { method: "POST" }
    );
  },
  resumePipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/resume` + agentQuery(agent),
      { method: "POST" }
    ),
  stopPipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/stop` + agentQuery(agent),
      { method: "POST" }
    ),
  resetPipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/reset` + agentQuery(agent),
      { method: "POST" }
    ),
  runStage: (name, stage, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/stages/${encodeURIComponent(stage)}/run` + agentQuery(agent),
      { method: "POST" }
    ),
  completeStageReview: (name, type, stage, reviewData, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/stages/${encodeURIComponent(stage)}/complete-review` + agentQuery(agent),
      { method: "POST", body: JSON.stringify(reviewData) }
    ),
  setAutoReview: (name, type, enabled, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/auto-review` + agentQuery(agent),
      { method: "POST", body: JSON.stringify({ enabled }) }
    ),
  getStageArtifacts: (name, type, stage) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/stages/${encodeURIComponent(stage)}/artifacts`
    ),
  reconcilePipeline: (name, type, agent) =>
    jfetch(
      `/api/projects/${encodeURIComponent(name)}/pipelines/${encodeURIComponent(type)}/reconcile` + agentQuery(agent)
    ),
  listPipelineTypes: (name) =>
    jfetch(`/api/projects/${encodeURIComponent(name)}/pipeline-types`),
};
