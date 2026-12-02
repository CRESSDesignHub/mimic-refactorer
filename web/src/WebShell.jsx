import React, { useEffect, useRef, useState, useImperativeHandle, forwardRef } from "react";
import { Terminal } from "xterm";
import { FitAddon } from "xterm-addon-fit";
import { api } from "./api";
import { getToken } from "./auth.js";
import { useI18n } from "./i18n";

// Brand SVG icon used by the AI Agent dropdown (web/public/agents/<id>.svg), the
// same as the four official logos in "Settings → Agents".
const agentIconSrc = (id) => `/agents/${encodeURIComponent(id)}.svg`;

/**
 * WebShell that connects to /ws/shell?project=<name>.
 * Exposes an imperative sendCommand(cmd) via ref so parent panels can inject prompts.
 */
const WebShell = forwardRef(function WebShell(
  { project, agent, agents, onAgentChange, onStatus, onStarting, onCollapse, onBlocked, onNotify },
  ref
) {
  const { t } = useI18n();
  const termRef = useRef(null);
  const containerRef = useRef(null);
  const wsRef = useRef(null);
  const fitRef = useRef(null);
  const roRef = useRef(null);
  const [status, setStatus] = useState("disconnected");
  // Bump this to force the connection effect to tear down the old WS and
  // start a brand-new session. Used by doReset() because [project, agent]
  // do not change on reset alone.
  const [reconnectNonce, setReconnectNonce] = useState(0);
  // Track recent auto-reconnect timestamps to break out of crash-loops
  // (e.g. the agent binary is missing → exits immediately every time).
  const exitTimesRef = useRef([]);
  const AUTO_RECONNECT_WINDOW_MS = 60 * 1000;
  const AUTO_RECONNECT_LIMIT = 10;
  // Ref-mirrored so the ws.onmessage closure always reads the latest value.
  const autoReconnectRef = useRef(true);
  // Set to true right before we intentionally close the WS ourselves, so
  // ws.onclose can distinguish user-initiated closes from network drops.
  const closingIntentionallyRef = useRef(false);
  // True while a user-initiated reset is in flight. Suppresses the
  // exit→auto-reconnect path so doReset() controls when the new WS opens.
  const resettingRef = useRef(false);
  // Reset-confirmation dialog state.
  const [confirmingReset, setConfirmingReset] = useState(false);
  useEffect(() => {
    if (!confirmingReset) return;
    const onKey = (e) => {
      if (e.key === "Escape") setConfirmingReset(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmingReset]);

  // AI Agent custom dropdown: shows the brand SVG icon; closes on outside click / Esc.
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const agentMenuRef = useRef(null);
  useEffect(() => {
    if (!agentMenuOpen) return;
    const onDocMouseDown = (e) => {
      if (agentMenuRef.current && !agentMenuRef.current.contains(e.target)) {
        setAgentMenuOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") setAgentMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [agentMenuOpen]);

  const safeFit = () => {
    const el = containerRef.current;
    const fit = fitRef.current;
    if (!el || !fit) return;
    if (el.clientWidth < 20 || el.clientHeight < 20) return; // container not ready
    try {
      fit.fit();
    } catch {}
  };

  // Create terminal once, keep it alive across project changes
  useEffect(() => {
    // The terminal background stays dark (decoupled from the app theme); only the
    // shell (panels/borders/text) follows the theme — otherwise the TUI's ANSI
    // foreground loses contrast and alt-screen mouse scroll/events can misbehave.
    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: { background: "#000000" },
      convertEol: false,
      scrollback: 5000,
      // Let the browser handle text selection so that native
      // copy (right-click / Ctrl+Shift+C) can grab it.
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);

    // ------- Copy support -------
    // Intercept keys that xterm would otherwise forward to the PTY when
    // the user is really just trying to copy. Returning false from
    // attachCustomKeyEventHandler stops xterm from processing the event.
    const copySelection = async () => {
      const sel = term.getSelection();
      if (!sel) return false;
      try {
        await navigator.clipboard.writeText(sel);
      } catch {
        // Fallback: use the deprecated execCommand path for insecure
        // contexts (e.g. plain http on LAN dev boxes).
        const ta = document.createElement("textarea");
        ta.value = sel;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
        } catch {}
        ta.remove();
      }
      term.clearSelection();
      return true;
    };
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // Ctrl+C or Ctrl+Insert copies IF there is a selection. Otherwise
      // we let it fall through (the server will still block Ctrl+C from
      // reaching the agent).
      if (
        (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === "c") ||
        (e.ctrlKey && e.key === "Insert")
      ) {
        if (term.hasSelection()) {
          copySelection();
          return false;
        }
      }
      // Ctrl+Shift+C — always try to copy (common terminal convention).
      if (e.ctrlKey && e.shiftKey && (e.key === "C" || e.key === "c")) {
        if (term.hasSelection()) {
          copySelection();
          return false;
        }
      }
      return true;
    });
    // Right-click on a selection copies. If nothing is selected we let
    // the browser show its native context menu.
    const onContextMenu = (e) => {
      if (term.hasSelection()) {
        e.preventDefault();
        copySelection();
      }
    };
    const containerEl = containerRef.current;
    containerEl.addEventListener("contextmenu", onContextMenu);

    // OSC 52 bridge: TUIs like OpenCode / tmux / neovim use ESC ] 52 ; c ;
    // <base64> BEL / ST to ask the host terminal to put text on the system
    // clipboard. xterm.js exposes this via registerOscHandler(52). Without
    // this bridge, hitting "copy" inside OpenCode looks like a no-op.
    const oscHandler = term.parser.registerOscHandler(52, (data) => {
      // Payload is "<clip>;<base64>" where <clip> ∈ {c,p,s,...}. Returning
      // false lets xterm fall through to its default handling for malformed
      // or empty payloads; a valid payload is consumed by this handler.
      const semi = data.indexOf(";");
      if (semi < 0) return false;
      const b64 = data.slice(semi + 1);
      let text = "";
      try {
        // atob only handles Latin-1; unescape/decodeURIComponent round-
        // trips to proper UTF-8.
        text = decodeURIComponent(escape(atob(b64)));
      } catch {
        return false;
      }
      if (!text) return false;
      (async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand("copy");
          } catch {}
          ta.remove();
        }
      })();
      return true; // handled
    });
    termRef.current = term;
    fitRef.current = fit;


    // Debounce container resizes: while the user is dragging the side
    // resizer the container is resized every frame, and calling fit() +
    // sending a WS resize on every frame makes the AI Agent TUI garble.
    // Wait until the container size has been stable for ~150ms, then fit
    // and notify the PTY exactly once — and only if cols/rows actually
    // changed. Emitting an identical resize can still make the TUI reflow.
    let debounceTimer = null;
    let lastCols = 0;
    let lastRows = 0;
    const ro = new ResizeObserver(() => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        safeFit();
        if (term.cols === lastCols && term.rows === lastRows) return;
        lastCols = term.cols;
        lastRows = term.rows;
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })
          );
          // Ctrl+L asks the TUI (Claude Code / vim / less) to redraw at the
          // new size. We deliberately do NOT clear the xterm scrollback here.
          ws.send(JSON.stringify({ type: "input", data: "\x0c" }));
        }
      }, 150);
    });
    ro.observe(containerRef.current);
    roRef.current = ro;

    // Multiple fit attempts to handle fonts loading / late layout
    requestAnimationFrame(safeFit);
    const t1 = setTimeout(safeFit, 100);
    const t2 = setTimeout(safeFit, 500);

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      clearTimeout(t1);
      clearTimeout(t2);
      ro.disconnect();
      containerEl.removeEventListener("contextmenu", onContextMenu);
      try {
        oscHandler?.dispose();
      } catch {}
      term.dispose();
    };
  }, []);

  // (Re)connect WebSocket whenever the selected project changes
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    // Close any previous connection
    if (wsRef.current) {
      try {
        closingIntentionallyRef.current = true;
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }
    // Fully reset xterm state before starting a new agent session. The
    // previous agent's TUI may have left the terminal in alt-screen mode
    // (which has no scrollback → scrollbar disappears); reset() clears
    // buffers, alt-screen, modes, so the new session starts clean.
    try {
      term.reset();
    } catch {}
    if (!project) {
      setStatus("disconnected");
      onStatus?.("disconnected");
      return;
    }
    // Backend marked the current Agent as unavailable (no matching API configured) —
    // don't open a WS; the render phase shows a notice in place of the terminal.
    const currentAgentInfo = agents?.find((a) => a.id === agent);
    if (currentAgentInfo && currentAgentInfo.available === false) {
      setStatus("unavailable");
      onStatus?.("unavailable");
      return;
    }

    const wsProto = window.location.protocol === "https:" ? "wss" : "ws";
    const qp = new URLSearchParams({ project });
    if (agent) qp.set("agent", agent);
    // Tell the server the viewport size up front so the PTY spawns at
    // the right dimensions. Without this, TUIs like OpenCode lay out
    // their input box on the very first paint at the server-side default
    // (120x30) and never fully reflow on later SIGWINCH — the input box
    // ends up hidden until the user drags the side resizer.
    // safeFit() first so term.cols/rows are current for a freshly reset
    // terminal (reset() above wiped them).
    safeFit();
    if (term.cols) qp.set("cols", String(term.cols));
    if (term.rows) qp.set("rows", String(term.rows));
    // Browser WebSocket cannot set an Authorization header; in authenticated
    // mode the token is sent as a query parameter.
    const wsToken = getToken();
    if (wsToken) qp.set("token", wsToken);
    const url = `${wsProto}://${window.location.host}/ws/shell?${qp.toString()}`;
    const ws = new WebSocket(url);
    wsRef.current = ws;
    setStatus("connecting");
    onStatus?.("connecting");

    ws.onopen = () => {
      setStatus("connected");
      onStatus?.("connected");
      safeFit();
      try {
        ws.send(
          JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })
        );
      } catch {}
      // The reattach-nudge (shrink cols then restore) only helps OpenCode.
      // Claude Code re-emits its entire conversation on every SIGWINCH,
      // which duplicates the scrollback and yanks the scrollbar to the
      // top. Plain shells don't need it either. So we DO NOT nudge here
      // unconditionally — instead we wait for the server's attach-hint
      // message which tells us whether the current PTY actually needs it.
      // Independently: for Claude Code specifically, after reattach the
      // xterm scrollbar can end up parked at the top because the
      // replayed buffer contains streamed rows that got pushed into
      // scrollback. Force the viewport back to the bottom on an
      // interval so any late-arriving bytes still leave us pinned at
      // the newest content. Stop as soon as the user scrolls up
      // themselves, or after a hard timeout in case replay is huge.
      if (agent === "claude") {
        const getViewport = () =>
          containerRef.current?.querySelector(".xterm-viewport");
        const forceScrollBottom = () => {
          try {
            term.scrollToBottom();
          } catch {}
          try {
            const vp = getViewport();
            if (vp) vp.scrollTop = vp.scrollHeight;
          } catch {}
        };
        let stopped = false;
        let lastScrollTop = -1;
        const iv = setInterval(() => {
          if (stopped) return;
          const vp = getViewport();
          if (vp) {
            // If the user manually scrolled UP (scrollTop dropped
            // below its previous max), stop hijacking their view.
            const atBottom =
              vp.scrollHeight - vp.clientHeight - vp.scrollTop < 2;
            if (
              lastScrollTop >= 0 &&
              vp.scrollTop < lastScrollTop - 4 &&
              !atBottom
            ) {
              stopped = true;
              clearInterval(iv);
              return;
            }
          }
          forceScrollBottom();
          if (vp) lastScrollTop = vp.scrollTop;
        }, 100);
        setTimeout(() => {
          stopped = true;
          clearInterval(iv);
        }, 3000);
        // Run one pass right away so the very first paint is already
        // at the bottom AND lastScrollTop gets a real baseline before
        // the interval starts its "user scrolled up" heuristic.
        forceScrollBottom();
      }
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "data") term.write(msg.data);
        else if (msg.type === "starting") {
          // Server spawned a fresh agent command for this session. Surface
          // it so the parent can disable pipeline controls during launch.
          onStarting?.();
        }
        else if (msg.type === "attach-hint") {
          // Server tells us whether the current PTY needs a size-nudge
          // relayout kick after replay. Only OpenCode in alt-screen mode
          // benefits; Claude Code has its own scroll-pinning loop in
          // ws.onopen and does NOT get nudged here (SIGWINCH would make
          // it re-emit the whole conversation into scrollback). Qwen Code
          // is never nudged either — the server blocks all resizes to it
          // (its repaint drops the conversation).
          if (msg.nudgeResize) {
            const nudgeCols = Math.max(20, term.cols - 1);
            const finalCols = term.cols;
            const finalRows = term.rows;
            setTimeout(() => {
              try {
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(
                  JSON.stringify({
                    type: "resize",
                    cols: nudgeCols,
                    rows: finalRows,
                  })
                );
              } catch {}
              setTimeout(() => {
                try {
                  if (ws.readyState !== WebSocket.OPEN) return;
                  ws.send(
                    JSON.stringify({
                      type: "resize",
                      cols: finalCols,
                      rows: finalRows,
                    })
                  );
                } catch {}
              }, 250);
            }, 100);
          }
        } else if (msg.type === "reset-ack") {
          // Server has torn down the session and marked it for a fresh
          // launch. Now safe to reconnect — closing intentionally so
          // ws.onclose doesn't fire a "disconnected" toast.
          closingIntentionallyRef.current = true;
          try {
            ws.close();
          } catch {}
          setReconnectNonce((n) => n + 1);
          // Clear resettingRef on next tick, after the effect re-runs.
          setTimeout(() => {
            resettingRef.current = false;
          }, 0);
        } else if (msg.type === "exit") {
          if (resettingRef.current) {
            // Expected exit as part of the reset flow — ignore, wait for
            // reset-ack to drive the reconnect.
            return;
          }
          term.write(`\r\n\x1b[90m[shell exited: ${msg.code}]\x1b[0m\r\n`);
          // The PTY (and thus the agent process, e.g. someone killed
          // `claude` / `opencode` on the host) is gone; the server has
          // already deleted the session, but the WS is still open on
          // both sides. Auto-reconnect so a fresh agent is spawned and
          // the previous conversation is resumed via -c. Break out of
          // the loop if we're just flapping.
          const now = Date.now();
          const times = exitTimesRef.current.filter(
            (ts) => now - ts < AUTO_RECONNECT_WINDOW_MS
          );
          times.push(now);
          exitTimesRef.current = times;
          const count = times.length;
          if (!autoReconnectRef.current || times.length > AUTO_RECONNECT_LIMIT) {
            autoReconnectRef.current = false;
            onNotify?.({
              kind: "err",
              msg: t(
                "agent.repeatedExitStopped",
                { count }
              ),
            });
            return;
          }
          term.write(`\r\n\x1b[90m[auto-reconnecting…]\x1b[0m\r\n`);
          onNotify?.({
            kind: "warn",
            msg: t("agent.exitReconnecting", {
              count,
            }),
          });
          closingIntentionallyRef.current = true;
          try {
            ws.close();
          } catch {}
          setReconnectNonce((n) => n + 1);
        } else if (msg.type === "error") {
          // createSession failed on the server side (e.g. no usable bash on
          // Windows). Print the reason into the terminal instead of silently
          // auto-recycling the connection.
          term.write(`\r\n\x1b[91m${msg.message}\x1b[0m\r\n`);
          onNotify?.({ kind: "err", msg: msg.message });
          closingIntentionallyRef.current = true;
          try {
            ws.close();
          } catch {}
        } else if (msg.type === "blocked") {
          // Server rejected a dangerous control key (Ctrl+C etc.). Surface
          // it as a toast — do NOT write into the terminal, or the TUI's
          // alt-screen layout will be corrupted.
          onBlocked?.();
        }
      } catch {}
    };
    ws.onclose = (ev) => {
      // 1008 = policy violation: the server rejected a missing/expired
      // token. Notify the app so its login gate can re-appear, and stay
      // disconnected instead of showing a generic "connection lost".
      if (ev.code === 1008) {
        setStatus("error");
        onStatus?.("error");
        try {
          window.dispatchEvent(new Event("app:unauthorized"));
        } catch {}
        return;
      }
      setStatus("disconnected");
      onStatus?.("disconnected");
      // Ignore closes we asked for (agent switch, project switch, reset,
      // auto-reconnect after exit). Anything else is worth surfacing.
      if (closingIntentionallyRef.current) {
        closingIntentionallyRef.current = false;
        return;
      }
      onNotify?.({
        kind: "err",
        msg:
          t("agent.connLost") + (ev.code ? ` (code ${ev.code})` : ""),
      });
    };
    ws.onerror = () => {
      setStatus("error");
      onStatus?.("error");
      onNotify?.({ kind: "err", msg: t("agent.connError") });
    };

    const disp = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: "input", data }));
    });

    return () => {
      disp.dispose();
      try {
        closingIntentionallyRef.current = true;
        ws.close();
      } catch {}
    };
  }, [project, agent, reconnectNonce, agents]);

  const doReset = () => {
    const ws = wsRef.current;
    const term = termRef.current;
    // Ask the server to tear down the session and mark it for a
    // truly-fresh launch. Actual reconnect happens when the server
    // acks with { type: "reset-ack" } — see ws.onmessage above. This
    // avoids a race where a naive close-and-reopen could arrive before
    // the server had cleared the CLI's session cache.
    if (ws && ws.readyState === WebSocket.OPEN) {
      resettingRef.current = true;
      ws.send(JSON.stringify({ type: "reset" }));
    } else {
      // No live WS — just force a reconnect. We can't request forceFresh
      // from the server in this state, but there's no session to reset
      // either, so a plain reconnect is fine.
      setReconnectNonce((n) => n + 1);
    }
    term?.reset();
    // Clear crash-loop counter so the fresh session doesn't inherit it.
    exitTimesRef.current = [];
    autoReconnectRef.current = true;
  };

  useImperativeHandle(ref, () => ({
    sendCommand(cmd) {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "command", data: cmd }));
      }
    },
    sendInput(data) {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    },
    // Ensure a live WS before a pipeline start dispatches its prompt. If the
    // connection is already OPEN, resolve immediately. Otherwise force the
    // effect to rebuild the WS (unless one is still connecting) and resolve
    // once the new socket reaches OPEN, or fail after a timeout so the caller
    // can abort loudly instead of writing the prompt into a session nobody is
    // watching (which looks like "start did nothing" until a refresh replays).
    async ensureConnected() {
      // Agent not configured — the WS effect never opens a socket for it, so
      // fail fast instead of waiting out the timeout.
      if (status === "unavailable") return false;
      const ws = wsRef.current;
      const st = ws ? ws.readyState : WebSocket.CLOSED;
      if (st === WebSocket.OPEN) return true;
      if (st !== WebSocket.CONNECTING) setReconnectNonce((n) => n + 1);
      return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearInterval(iv);
          resolve(ok);
        };
        const iv = setInterval(() => {
          const w = wsRef.current;
          if (w && w.readyState === WebSocket.OPEN) finish(true);
        }, 150);
        setTimeout(() => finish(false), 15000);
      });
    },
    reset: doReset,
    focus() {
      termRef.current?.focus();
    },
    fit() {
      safeFit();
    },
  }));

  const currentAgent = agents?.find((a) => a.id === agent);

  return (
    <>
      <div className="side-header">
        <div>
          <strong>AI Agent</strong>{" "}
          <span className="status">
            [{project || "no project"}] · {status.charAt(0).toUpperCase() + status.slice(1)}
          </span>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          {agents && agents.length > 0 && (
            <div className="agent-select" ref={agentMenuRef}>
              <button
                type="button"
                className="agent-select-trigger"
                onClick={() => setAgentMenuOpen((v) => !v)}
                title={t("agent.switchAgent")}
                aria-haspopup="listbox"
                aria-expanded={agentMenuOpen}
              >
                <img
                  className="agent-select-icon"
                  src={agentIconSrc(agent)}
                  alt=""
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
                <span className="agent-select-label">
                  {agents.find((a) => a.id === agent)?.label || agent}
                </span>
                <span className="agent-select-caret">▾</span>
              </button>
              {agentMenuOpen && (
                <div className="agent-select-menu" role="listbox">
                  {agents.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      role="option"
                      aria-selected={a.id === agent}
                      className={`agent-select-option${
                        a.id === agent ? " selected" : ""
                      }`}
                      onClick={() => {
                        onAgentChange?.(a.id);
                        setAgentMenuOpen(false);
                      }}
                    >
                      <img
                        className="agent-select-icon"
                        src={agentIconSrc(a.id)}
                        alt=""
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                      <span className="agent-select-option-label">
                        {a.label || a.id}
                        {a.available === false ? t("agent.notConfiguredSuffix") : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            className="tiny"
            title={t(
              "agent.restartKeepHistory"
            )}
            onClick={async () => {
              // Manual reconnect: clear the crash-loop counter, kill
              // the current PTY on the server (so a NEW agent process
              // spawns for the new WS attach), then force the effect
              // to rebuild the WS.
              exitTimesRef.current = [];
              autoReconnectRef.current = true;
              onNotify?.({ kind: "warn", msg: t("agent.restarting") });
              // Give the user a visible cue that something happened
              // (otherwise "reconnect" on an already-connected shell
              // is invisible — the WS blip is faster than a frame).
              try {
                termRef.current?.reset();
              } catch {}
              if (project) {
                try {
                  await api.killSession(project, agent);
                } catch {
                  // 404 = no live session on server; that's fine, we
                  // still want to trigger a reconnect below.
                }
              }
              setReconnectNonce((n) => n + 1);
            }}
          >
            {t("agent.reconnect")}
          </button>
          <button
            className="tiny"
            title={t("agent.terminateRestart")}
            onClick={() => setConfirmingReset(true)}
          >
            {t("common.reset")}
          </button>
          {onCollapse && (
            <button
              className="tiny"
              title={t("agent.collapseSidebar")}
              onClick={onCollapse}
            >
              {t("common.collapse")}
            </button>
          )}
        </div>
      </div>
      <div
        style={{
          position: "relative",
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div className="terminal-wrap" ref={containerRef} />
        {currentAgent && currentAgent.available === false && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: "var(--term-bg, #000)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 24,
              textAlign: "center",
              zIndex: 2,
            }}
          >
            <div style={{ maxWidth: 420, lineHeight: 1.6 }}>
              <div
                style={{
                  fontSize: 14,
                  color: "var(--warning, #d97706)",
                  marginBottom: 8,
                }}
              >
                {t("agent.notConfiguredWarning")}
                {currentAgent.reason || t("agent.noApiConfigured")}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {t("agent.configureApiHint")}
              </div>
            </div>
          </div>
        )}
      </div>
      {confirmingReset && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmingReset(false);
          }}
        >
          <div
            className="modal confirm"
            role="dialog"
            aria-modal="true"
            aria-label={t("agent.resetSessionTitle")}
          >
            <div className="modal-header">
              <strong>{t("agent.resetSessionQ")}</strong>
              <button
                className="icon-btn"
                onClick={() => setConfirmingReset(false)}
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
              {t("agent.resetSessionDesc")}
            </div>
            <div className="modal-footer">
              <button onClick={() => setConfirmingReset(false)}>
                {t("common.cancel")}
              </button>
              <button
                className="danger"
                onClick={() => {
                  setConfirmingReset(false);
                  doReset();
                }}
              >
                {t("common.reset")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
});

export default WebShell;
