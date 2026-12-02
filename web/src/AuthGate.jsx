import React, { useCallback, useEffect, useState } from "react";
import {
  clearToken,
  getToken,
  onUnauthorized,
  setToken,
} from "./auth.js";
import { useI18n } from "./i18n";

// Bootstrap auth state:
//   - "checking": probing the backend / validating a stored token
//   - "open":      local mode (no AUTH_TOKEN) or token accepted
//   - "login":     backend requires a token and none is valid
//
// While the gate is not "open" the application tree is not mounted, so no
// business API is called before authentication succeeds.
export default function AuthGate({ children }) {
  const { t } = useI18n();
  const [state, setState] = useState("checking");
  const [tokenInput, setTokenInput] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const verify = useCallback(async () => {
    setState("checking");
    try {
      // Public endpoint: tells us whether the backend enforces auth.
      const status = await fetch("/api/auth-status").then((r) => r.json());
      if (!status.authEnabled) {
        setState("open");
        return;
      }
      // Auth is enabled: validate the stored token with a cheap protected
      // call. A 401 means the user must log in.
      if (getToken()) {
        const r = await fetch("/api/projects", {
          headers: { Authorization: `Bearer ${getToken()}` },
        });
        if (r.ok) {
          setState("open");
          return;
        }
        clearToken();
      }
      setState("login");
    } catch {
      // Backend unreachable: keep the app mounted so existing error/empty
      // states can surface; retries happen on the next request.
      setState("open");
    }
  }, []);

  useEffect(() => {
    verify();
    // A token rejected mid-session (REST 401 or WS close 1008) reopens the
    // login screen.
    const offUnauthorized = onUnauthorized(() => {
      clearToken();
      setState("login");
    });
    return () => {
      offUnauthorized();
    };
  }, [verify]);

  const submit = useCallback(
    async (e) => {
      e.preventDefault();
      const value = tokenInput.trim();
      if (!value) return;
      setSubmitting(true);
      setError("");
      try {
        setToken(value);
        const r = await fetch("/api/projects", {
          headers: { Authorization: `Bearer ${value}` },
        });
        if (r.ok) {
          setState("open");
          return;
        }
        clearToken();
        setError(t("auth.invalidToken"));
        setState("login");
      } catch {
        clearToken();
        setError(t("auth.networkError"));
        setState("login");
      } finally {
        setSubmitting(false);
      }
    },
    [tokenInput, t]
  );

  if (state === "open") return children;
  if (state === "checking") {
    return <div className="auth-gate">{t("auth.checking")}</div>;
  }

  return (
    <div className="auth-gate">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-title">{t("auth.title")}</div>
        <div className="auth-hint">{t("auth.hint")}</div>
        <input
          className="auth-input"
          type="password"
          autoFocus
          value={tokenInput}
          placeholder={t("auth.placeholder")}
          onChange={(e) => setTokenInput(e.target.value)}
          autoComplete="current-password"
        />
        {error ? <div className="auth-error">{error}</div> : null}
        <button className="primary" type="submit" disabled={submitting}>
          {submitting ? t("auth.submitting") : t("auth.submit")}
        </button>
      </form>
    </div>
  );
}
