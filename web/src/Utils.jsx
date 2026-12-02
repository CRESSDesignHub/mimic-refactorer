import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n";

export const STATUS_LABELS = {
  pending: "status.pending",
  ready: "status.ready",
  running: "status.running",
  regressing: "status.regressing",
  paused: "status.paused",
  waiting_review: "status.awaitingReview",
  rolling_back: "status.rollingBack",
  retrying: "status.retrying",
  blocked: "status.blocked",
  passed: "status.passed",
  failed: "status.failed",
};

export const STATUS_CLASSES = {
  pending: "",
  ready: "pw-ready",
  running: "pw-running",
  regressing: "pw-regressing",
  paused: "pw-paused",
  waiting_review: "pw-waiting",
  rolling_back: "pw-rolling",
  retrying: "pw-retrying",
  blocked: "pw-blocked",
  passed: "pw-passed",
  failed: "pw-failed",
};

export function runningStatuses() {
  return new Set(["running", "rolling_back", "retrying"]);
}

export function isRunningStatus(status) {
  return runningStatuses().has(status);
}

export function formatTime(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return iso;
  }
}

export function formatDateTime(value) {
  if (!value) return "";
  try {
    const d = new Date(value);
    if (isNaN(d.getTime())) return value;
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return value;
  }
}

export function formatDuration(seconds) {
  if (seconds == null || seconds < 0) return "-";
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatDurationPrecise(seconds) {
  if (seconds == null || seconds < 0) return "-";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

const LOG_LEVELS = new Set(["INFO", "WARN", "ERROR", "DEBUG", "TRACE"]);

// Parse a structured log line shaped "[timestamp] [LEVEL] message" using a
// linear scan instead of a nested-quantifier regex on untrusted text
// (S5852 ReDoS hotspot). Non-matching lines fall back to a plain INFO entry.
export function parseLogLine(line) {
  const fallback = { ts: "", level: "INFO", msg: line, raw: line };
  if (!line.startsWith("[")) return fallback;
  const tsEnd = line.indexOf("]");
  if (tsEnd <= 1) return fallback;
  const ts = line.slice(1, tsEnd);
  let pos = tsEnd + 1;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    pos += 1;
  }
  if (line[pos] !== "[") return fallback;
  const levelEnd = line.indexOf("]", pos + 1);
  if (levelEnd < 0) return fallback;
  const level = line.slice(pos + 1, levelEnd);
  if (!LOG_LEVELS.has(level)) return fallback;
  pos = levelEnd + 1;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    pos += 1;
  }
  // Mirror the regex anchor: without the m flag, $ does not match when the
  // line ends with CR or LF, so such lines fall back to unstructured output.
  const lastChar = line[line.length - 1];
  if (lastChar === "\r" || lastChar === "\n") return fallback;
  const bucket = level === "DEBUG" || level === "TRACE" ? "INFO" : level;
  return { ts, level: bucket, msg: line.slice(pos), raw: line };
}

export function StatusBadge({ status, title }) {
  const { t } = useI18n();
  const cls = STATUS_CLASSES[status] || "";
  return (
    <span className={`pw-badge ${cls}`} title={title}>
      {t(STATUS_LABELS[status] || status || "common.unknown")}
    </span>
  );
}

// Only set title when the text is truncated (an ellipsis appears), so hovering shows the
// full content; when it doesn't overflow, no tooltip is shown.
export function TruncatedTitle({ text, className, ...rest }) {
  const ref = useRef(null);
  const [truncated, setTruncated] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setTruncated(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    if (ro) ro.observe(el);
    window.addEventListener("resize", check);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [text]);
  return (
    <span
      ref={ref}
      className={className}
      title={truncated ? text : undefined}
      {...rest}
    >
      {text}
    </span>
  );
}
