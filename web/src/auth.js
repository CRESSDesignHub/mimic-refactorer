// Lightweight shared-token support for remote deployments.
//
// The backend runs in two modes:
//   - local mode (AUTH_TOKEN unset): no token is needed, every helper below
//     behaves as a no-op so the zero-config development flow is unchanged.
//   - authenticated mode (AUTH_TOKEN set): REST calls carry
//     "Authorization: Bearer <token>", while EventSource / WebSocket / direct
//     download links append "?token=<token>" because those browser APIs
//     cannot set custom request headers.
//
// The token is persisted in localStorage so a page reload keeps the session.

const TOKEN_KEY = "auth-token";

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setToken(token) {
  const value = String(token || "").trim();
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

// Append the token to a URL's query string (used for EventSource, WebSocket
// and binary downloads). Returns the URL unchanged in local mode or when no
// token has been entered yet.
export function withToken(url) {
  const token = getToken();
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

// fetch wrapper that injects the bearer header and translates 401 responses
// into a global "app:unauthorized" event so the login gate can reappear.
export async function authFetch(url, options = {}) {
  const token = getToken();
  const headers = new Headers(options.headers || {});
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    notifyUnauthorized();
    const err = new Error("unauthorized");
    err.unauthorized = true;
    throw err;
  }
  return res;
}

// --- Simple global event, avoiding any global state framework ---

const UNAUTHORIZED = "app:unauthorized";

function notifyUnauthorized() {
  try {
    window.dispatchEvent(new Event(UNAUTHORIZED));
  } catch {}
}

export function onUnauthorized(handler) {
  window.addEventListener(UNAUTHORIZED, handler);
  return () => window.removeEventListener(UNAUTHORIZED, handler);
}
