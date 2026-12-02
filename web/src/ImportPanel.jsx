import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useI18n } from "./i18n";

// Strip trailing slash/backslash characters with a linear scan. Regexes
// like /[/\\]+$/ are flagged as ReDoS hotspots (S5852).
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (ch !== "/" && ch !== "\\") break;
    end -= 1;
  }
  return value.slice(0, end);
}

// Fold `\r`-based line rewrites (git progress like "Receiving objects: 50%")
// into single overwritten lines, so the log area stays readable.
function appendGitProgress(prev, chunk) {
  let out = prev;
  for (const ch of chunk) {
    if (ch === "\r") {
      const nl = out.lastIndexOf("\n");
      out = nl >= 0 ? out.slice(0, nl + 1) : "";
    } else {
      out += ch;
    }
  }
  return out;
}

// Style for all bottom buttons in the "import project" dialog, matching the global
// settings "save" button: tiny + minWidth: 64 + centered; primary uses the blue accent,
// destructive red danger, and neutral helpers (e.g. "clear") keep the text-muted border.
const IMPORT_BTN_STYLE = {
  minWidth: 64,
  boxSizing: "border-box",
  textAlign: "center",
  color: "var(--accent)",
  borderColor: "var(--accent)",
};
const IMPORT_BTN_DANGER_STYLE = {
  minWidth: 64,
  boxSizing: "border-box",
  textAlign: "center",
  color: "var(--danger)",
  borderColor: "var(--danger)",
};
const IMPORT_BTN_NEUTRAL_STYLE = {
  minWidth: 64,
  boxSizing: "border-box",
  textAlign: "center",
};

export default function ImportPanel({ onImported, toast, embedded = false }) {
  const { t } = useI18n();
  const [tab, setTab] = useState("local");
  const [busy, setBusy] = useState(false);

  // local
  const [localName, setLocalName] = useState("");
  const [localPath, setLocalPath] = useState("");
  // Toggles the directory picker dialog. When open, <DirectoryPicker> handles the
  // browsing logic and calls onPick to fill the absolute path back into localPath.
  const [pickerOpen, setPickerOpen] = useState(false);
  // git
  const [gitUrl, setGitUrl] = useState("");
  const [gitBranch, setGitBranch] = useState("");
  const [gitName, setGitName] = useState("");
  const [gitJob, setGitJob] = useState(null); // { id, status }
  const [gitLog, setGitLog] = useState("");
  const gitLogRef = useRef(null);
  const esRef = useRef(null);
  // zip
  const [zipName, setZipName] = useState("");
  const [zipFile, setZipFile] = useState(null);
  const zipFileRef = useRef(null);
  // Dropzone highlight state; reuses the same .dragover styles as the "skill upload" dialog's dropzone.
  const [zipDragOver, setZipDragOver] = useState(false);

  // The last auto-filled project name. Once the user edits it manually the current
  // value no longer matches, so we stop auto-syncing to avoid overwriting their input;
  // clearing it back to the matched state resumes auto-sync. Each tab tracks its own.
  const autoLocalRef = useRef("");
  const autoGitRef = useRef("");
  const autoZipRef = useRef("");

  // Derive a default project name from each tab's "source", matching the backend's
  // safeProjectName rules:
  //   - Local: path basename (trailing slashes stripped)
  //   - Git: last URL segment minus .git; ZIP: filename minus extension
  function suggestFromPath(p) {
    if (!p) return "";
    const trimmed = trimTrailingSlashes(p.trim());
    if (!trimmed) return "";
    const parts = trimmed.split(/[/\\]/);
    return parts[parts.length - 1] || "";
  }
  function suggestFromGitUrl(u) {
    if (!u) return "";
    const trimmed = trimTrailingSlashes(u.trim());
    if (!trimmed) return "";
    const last = trimmed.split(/[/\\]/).pop() || "";
    return last.replace(/\.git$/i, "");
  }
  function suggestFromZipName(name) {
    if (!name) return "";
    return name.replace(/\.zip$/i, "");
  }

  // Auto-sync the project name when the local path changes.
  useEffect(() => {
    const suggested = suggestFromPath(localPath);
    // Only overwrite when the project name is still the last auto value (or not filled yet).
    setLocalName((cur) => {
      if (cur === autoLocalRef.current) {
        autoLocalRef.current = suggested;
        return suggested;
      }
      return cur;
    });
  }, [localPath]);

  useEffect(() => {
    const suggested = suggestFromGitUrl(gitUrl);
    setGitName((cur) => {
      if (cur === autoGitRef.current) {
        autoGitRef.current = suggested;
        return suggested;
      }
      return cur;
    });
  }, [gitUrl]);

  useEffect(() => {
    const suggested = suggestFromZipName(zipFile?.name || "");
    setZipName((cur) => {
      if (cur === autoZipRef.current) {
        autoZipRef.current = suggested;
        return suggested;
      }
      return cur;
    });
  }, [zipFile]);

  useEffect(() => {
    if (gitLogRef.current) gitLogRef.current.scrollTop = gitLogRef.current.scrollHeight;
  }, [gitLog]);

  useEffect(() => () => esRef.current?.close(), []);

  async function run(fn) {
    setBusy(true);
    try {
      const p = await fn();
      toast(t("import.imported", { name: p.name }));
      onImported?.(p.name);
    } catch (e) {
      toast(t("import.failedMessage", { message: e.message }), "err");
    } finally {
      setBusy(false);
    }
  }

  async function startGitClone() {
    setGitLog("");
    setGitJob(null);
    setBusy(true);
    try {
      const { jobId, name } = await api.importGit(gitName, gitUrl, gitBranch);
      setGitJob({ id: jobId, status: "running", name });
      // Open SSE
      const es = new EventSource(api.gitJobEventsUrl(jobId));
      esRef.current = es;
      es.addEventListener("log", (ev) => {
        try {
          const text = JSON.parse(ev.data);
          setGitLog((prev) => appendGitProgress(prev, text));
        } catch {}
      });
      es.addEventListener("status", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          setGitJob((cur) => ({ ...(cur || {}), ...data }));
          if (data.status === "done") {
            toast(t("import.imported", { name: data.name }));
            onImported?.(data.name);
          } else if (data.status === "canceled") {
            toast(t("import.cloneTerminated"), "err");
          } else if (data.status === "error") {
            toast(t("import.cloneFailed", { error: data.error || data.exitCode }), "err");
          }
        } catch {}
        es.close();
        esRef.current = null;
        setBusy(false);
      });
      es.onerror = () => {
        es.close();
        esRef.current = null;
        setBusy(false);
      };
    } catch (e) {
      toast(t("import.cloneStartFailed", { message: e.message }), "err");
      setBusy(false);
    }
  }

  async function cancelGitClone() {
    if (!gitJob?.id) return;
    try {
      await api.cancelGitJob(gitJob.id);
      toast(t("import.terminateRequested"));
    } catch (e) {
      toast(t("import.terminateFailed", { message: e.message }), "err");
    }
  }

  const gitRunning = gitJob && gitJob.status === "running";

  return (
    <div
      className={embedded ? "" : "card"}
      // In embedded mode fill the parent container (modal-body) with the panel,
      // then use a flex column to pin the "import" button to the bottom-left.
      style={
        embedded
          ? { display: "flex", flexDirection: "column", height: "100%" }
          : undefined
      }
    >
      {!embedded && <h3>{t("import.importProject")}</h3>}
      <div className="tabs">
        <div
          className={`tab ${tab === "local" ? "active" : ""}`}
          onClick={() => setTab("local")}
        >
          {t("import.localPath")}
        </div>
        <div
          className={`tab ${tab === "git" ? "active" : ""}`}
          onClick={() => setTab("git")}
        >
          {t("import.gitRepo")}
        </div>
        <div
          className={`tab ${tab === "zip" ? "active" : ""}`}
          onClick={() => setTab("zip")}
        >
          {t("import.zipUpload")}
        </div>
      </div>

      {tab === "local" && (
        <div className="import-tab-body">
          <div className="row">
            <label>{t("project.name")}</label>
            <input
              type="text"
              placeholder={t("import.defaultDirName")}
              value={localName}
              onChange={(e) => setLocalName(e.target.value)}
            />
          </div>
          <div className="row">
            <label>{t("import.absolutePath")}</label>
            {/* Input + browse button: still supports typing a path by hand (for power
                users / pasting from a terminal), or clicking "browse" to pick directly. */}
            <div style={{ display: "flex", flex: 1, gap: 6 }}>
              <input
                type="text"
                placeholder="/opt/my-project"
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="tiny"
                onClick={() => setPickerOpen(true)}
                title={t("import.browseDirectory")}
                style={IMPORT_BTN_NEUTRAL_STYLE}
              >
                {t("import.browseEllipsis")}
              </button>
            </div>
          </div>
          <div className="import-actions">
            <button
              className="tiny"
              disabled={busy || !localPath}
              onClick={() => run(() => api.importLocal(localName, localPath))}
              title={t("import.symlink")}
              style={IMPORT_BTN_STYLE}
            >
              {t("import.importAction")}
            </button>
          </div>
        </div>
      )}

      {tab === "git" && (
        <div className="import-tab-body">
          <div className="row">
            <label>{t("project.name")}</label>
            <input
              type="text"
              placeholder={t("import.defaultFromUrl")}
              value={gitName}
              onChange={(e) => setGitName(e.target.value)}
              disabled={gitRunning}
            />
          </div>
          <div className="row">
            <label>{t("import.repoUrl")}</label>
            <input
              type="url"
              placeholder="https://github.com/xxx/yyy.git"
              value={gitUrl}
              onChange={(e) => setGitUrl(e.target.value)}
              disabled={gitRunning}
            />
          </div>
          <div className="row">
            <label>{t("import.gitBranch")}</label>
            <input
              type="text"
              placeholder={t("import.optional")}
              value={gitBranch}
              onChange={(e) => setGitBranch(e.target.value)}
              disabled={gitRunning}
            />
          </div>
          {(gitLog || gitJob) && (
            <div className="git-log" ref={gitLogRef}>
              {gitLog || t("source.waitingOutput")}
            </div>
          )}
          <div className="import-actions">
            {gitJob && (
              <span
                className={`pill ${
                  gitJob.status === "done"
                    ? "ok"
                    : gitJob.status === "running"
                    ? ""
                    : "warn"
                }`}
                style={{ alignSelf: "center" }}
              >
                {gitJob.status}
              </span>
            )}
            {/* Only show "stop" while a clone is actually running, so a permanently
                disabled red button never appears in non-running states. */}
            {gitRunning && (
              <button
                className="tiny"
                onClick={cancelGitClone}
                style={IMPORT_BTN_DANGER_STYLE}
              >
                {t("common.stop")}
              </button>
            )}
            <button
              className="tiny"
              disabled={gitRunning || !gitUrl}
              onClick={startGitClone}
              title={t("import.gitClone")}
              style={IMPORT_BTN_STYLE}
            >
              {t("import.importAction")}
            </button>
          </div>
        </div>
      )}

      {tab === "zip" && (
        <div className="import-tab-body">
          <div className="row">
            <label>{t("project.name")}</label>
            <input
              type="text"
              placeholder={t("import.defaultFileName")}
              value={zipName}
              onChange={(e) => setZipName(e.target.value)}
            />
          </div>
          {/* Drag or click to select a zip; styling matches the dropzone in the "create skill" dialog. */}
          <div
            className={`dropzone ${zipDragOver ? "dragover" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setZipDragOver(true);
            }}
            onDragLeave={() => setZipDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setZipDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (!f) return;
              if (!/\.zip$/i.test(f.name)) {
                toast(t("import.selectZip"), "err");
                return;
              }
              setZipFile(f);
            }}
            onClick={() => zipFileRef.current?.click()}
          >
            {zipFile ? (
              <>
                <div className="dz-icon">📄</div>
                <div className="dz-title">{zipFile.name}</div>
                <div className="dz-desc" style={{ color: "var(--success)" }}>
                  {t('import.fileSelectedClickImport')}
                </div>
              </>
            ) : (
              <>
                <div className="dz-icon">📦</div>
                <div className="dz-title">{t("import.uploadZipHint")}</div>
                <div className="dz-desc">{t("import.zipOnlyHint")}</div>
              </>
            )}
            <input
              ref={zipFileRef}
              type="file"
              accept=".zip"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                setZipFile(f);
                e.target.value = "";
              }}
            />
          </div>
          <div className="import-actions">
            {zipFile && (
              <button
                type="button"
                className="tiny"
                onClick={() => {
                  setZipFile(null);
                  if (zipFileRef.current) zipFileRef.current.value = "";
                }}
                disabled={busy}
                title={t("import.clearFile")}
                style={IMPORT_BTN_DANGER_STYLE}
              >
                {t("common.clear")}
              </button>
            )}
            <button
              className="tiny"
              disabled={busy || !zipFile}
              onClick={() => run(() => api.importZip(zipName, zipFile))}
              title={t("import.uploadExtract")}
              style={IMPORT_BTN_STYLE}
            >
              {t("import.importAction")}
            </button>
          </div>
        </div>
      )}
      {pickerOpen && (
        <DirectoryPicker
          initialPath={localPath}
          onCancel={() => setPickerOpen(false)}
          onPick={(p) => {
            setLocalPath(p);
            setPickerOpen(false);
          }}
          toast={toast}
        />
      )}
    </div>
  );
}

// Directory picker dialog, expanding level by level via GET /api/fs/list: the top
// level lists "home + drives" (or backend whitelisted roots); clicking a subdirectory
// descends and breadcrumbs / up buttons go back. "Select this directory" returns the path.
function DirectoryPicker({ initialPath, onCancel, onPick, toast }) {
  const { t } = useI18n();
  const [current, setCurrent] = useState(initialPath || "");
  const [data, setData] = useState(null); // { path, parent, entries }
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [manualInput, setManualInput] = useState(initialPath || "");

  // Close on ESC
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const load = useCallback(async (p) => {
    setLoading(true);
    setError("");
    try {
      const d = await api.fsList(p || "");
      setData(d);
      setCurrent(d.path || "");
      setManualInput(d.path || p || "");
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(initialPath || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function enter(entry) {
    load(entry.path);
  }
  function goUp() {
    if (data?.parent) load(data.parent);
    else load(""); // back to entry-point list
  }
  function goManual() {
    const p = manualInput.trim();
    if (!p) {
      load("");
      return;
    }
    load(p);
  }

  const canPick = !!current && !loading;

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("import.selectDirectory")}
        onClick={(e) => e.stopPropagation()}
        // Fixed dialog size: varying entry counts otherwise make the dialog height jump
        // around, which looks bad. A fixed height plus an inner scrolling list keeps the
        // viewport stable no matter which directory is entered.
        style={{
          maxWidth: 640,
          width: "min(640px, 90vw)",
          height: "min(560px, 80vh)",
          minHeight: 0,
        }}
      >
        <div className="modal-header">
          <strong>{t("import.selectDirectory")}</strong>
          <button
            className="icon-btn"
            onClick={onCancel}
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
        <div
          className="modal-body"
          style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
        >
          {/* Path input on top + up button: allows pasting an address directly or going back up one level. */}
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            <button
              type="button"
              className="tiny"
              onClick={goUp}
              disabled={loading || (!data?.parent && !current)}
              title={t("import.upOneLevel")}
              style={IMPORT_BTN_NEUTRAL_STYLE}
            >
              {t("source.upOneLevelArrow")}
            </button>
            <input
              type="text"
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  goManual();
                }
              }}
              placeholder={t("import.pastePathHint")}
              spellCheck={false}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="tiny"
              onClick={goManual}
              disabled={loading}
              style={IMPORT_BTN_NEUTRAL_STYLE}
            >
              {t("import.go")}
            </button>
          </div>
          {error && (
            <div
              style={{
                color: "var(--danger)",
                fontSize: 12,
                marginBottom: 8,
              }}
            >
              {error}
            </div>
          )}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              border: "1px solid var(--border)",
              borderRadius: 6,
              background: "var(--code-bg)",
            }}
          >
            {loading ? (
              <div className="empty" style={{ padding: 20 }}>{t("common.loading")}</div>
            ) : data && data.entries.length === 0 ? (
              <div className="empty" style={{ padding: 20 }}>
                {t("source.noExpandableDirs")}
              </div>
            ) : (
              <ul
                style={{
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                }}
              >
                {data?.entries.map((e) => (
                  <li
                    key={e.path}
                    onClick={() => enter(e)}
                    onDoubleClick={() => enter(e)}
                    style={{
                      padding: "6px 10px",
                      cursor: "pointer",
                      fontSize: 13,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      borderBottom: "1px solid var(--border)",
                    }}
                    onMouseEnter={(ev) =>
                      (ev.currentTarget.style.background = "var(--bg-hover)")
                    }
                    onMouseLeave={(ev) =>
                      (ev.currentTarget.style.background = "transparent")
                    }
                    title={e.path}
                  >
                    <span aria-hidden="true">
                      {e.isSymlink ? "🔗" : "📁"}
                    </span>
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {e.name}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <div className="modal-footer">
          <div
            style={{
              flex: 1,
              alignSelf: "center",
              color: "var(--text-muted)",
              fontSize: 12,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={current || ""}
          >
            {current ? t("source.currentPath", { current }) : t("import.selectEntryAbove")}
          </div>
          <button
            type="button"
            className="tiny"
            onClick={onCancel}
            style={IMPORT_BTN_NEUTRAL_STYLE}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="tiny"
            disabled={!canPick}
            onClick={() => {
              if (!current) {
                toast?.(t("source.enterDirectoryFirst"), "err");
                return;
              }
              onPick(current);
            }}
            style={IMPORT_BTN_STYLE}
          >
            {t("import.selectThisDir")}
          </button>
        </div>
      </div>
    </div>
  );
}