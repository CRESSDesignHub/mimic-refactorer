#!/usr/bin/env bash
#
# One-click local service management for Mimic Refactorer.
# Installs a systemd unit so the app starts now and boots with the machine.
#
# Usage:
#   sudo ./deploy/service.sh install [PORT] [HOST] install unit, enable autostart, start
#                                            first install: defaults PORT=5174 HOST=0.0.0.0
#                                            reinstall without args: keep env values
#                                            reinstall with args: overwrite only given HOST/PORT
#                                            (AUTH_TOKEN is preserved in every case)
#   sudo ./deploy/service.sh uninstall        stop, disable, remove unit and deploy/service.env
#   ./deploy/service.sh start | stop | restart | status
#   ./deploy/service.sh update                rebuild web/dist, then restart (run after pulling code)
#   ./deploy/service.sh logs [LINES]          follow journal logs (default last 100)
#
# All runtime config (HOST/PORT/AUTH_TOKEN/model credentials) lives in
# deploy/service.env, which is created on first install (or after uninstall)
# with a random AUTH_TOKEN and is preserved on reinstall.

set -euo pipefail

# Resolve the project root from this script's own location.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_NAME="mimic-refactorer"
UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}.service"
TEMPLATE="${SCRIPT_DIR}/${SERVICE_NAME}.service"

# Prefer an explicit node, otherwise the one on PATH.
NODE_BIN="$(command -v node || true)"
[ -n "${NODE_BIN:-}" ] || { echo "[ERROR] node not found on PATH (Node.js >= 18 required)" >&2; exit 1; }
NODE_BIN_DIR="$(dirname "${NODE_BIN}")"

# Run the service as the owner of the project dir (keeps workspace perms intact).
SERVICE_USER="$(stat -c '%U' "${APP_DIR}")"

need_root() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "[ERROR] this action requires root, rerun with: sudo $0 $*" >&2
    exit 1
  fi
}

# Pick the primary reachable LAN/egress IPv4. `hostname -I` lists every
# interface (docker0, libvirt virbr0, veth...), so derive the address from
# the default route instead; fall back to the first global address.
detect_lan_ip() {
  local ip=""
  if command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}')"
  fi
  if [ -z "${ip}" ] && command -v hostname >/dev/null 2>&1; then
    # Last-resort heuristic only; real LANs may legitimately use 172.16/12,
    # so do not filter by range here.
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  echo "${ip:-<host-ip>}"
}

ensure_built() {
  if [ ! -f "${APP_DIR}/web/dist/index.html" ]; then
    echo "[INFO] web/dist missing, building frontend first..."
    (cd "${APP_DIR}" && npm run build:web)
  fi
  if [ ! -d "${APP_DIR}/server/node_modules" ]; then
    echo "[INFO] server dependencies missing, installing..."
    npm --prefix "${APP_DIR}/server" install
  fi
}

install_unit() {
  need_root install
  # Explicit args (distinguished from defaults) override the corresponding
  # HOST/PORT in an existing service.env; the AUTH_TOKEN is never changed.
  local port_arg="${1:-}"
  local host_arg="${2:-}"
  local port="${port_arg:-5174}"
  local host="${host_arg:-0.0.0.0}"
  ensure_built

  echo "[INFO] installing ${UNIT_PATH} (user=${SERVICE_USER})"
  # Render placeholders in the unit template (HOST/PORT come from service.env).
  sed \
    -e "s|__APP_DIR__|${APP_DIR}|g" \
    -e "s|__NODE_BIN__|${NODE_BIN}|g" \
    -e "s|__NODE_BIN_DIR__|${NODE_BIN_DIR}|g" \
    -e "s|__SERVICE_USER__|${SERVICE_USER}|g" \
    "${TEMPLATE}" > "${UNIT_PATH}"

  # service.env lifecycle: only generated when absent (first install, or
  # after uninstall which deletes it). On reinstall the file and its
  # AUTH_TOKEN / model credentials are preserved; explicit PORT/HOST args
  # overwrite just those two lines in place.
  local auth_token=""
  local env_created=0
  local env_overridden=0
  local env_file="${APP_DIR}/deploy/service.env"
  if [ -f "${env_file}" ]; then
    auth_token="$(sed -n 's/^AUTH_TOKEN=//p' "${env_file}" | tail -n1 | tr -d '\r')"
    # Effective values come from the env file unless overridden by explicit args.
    if [ -n "${port_arg}" ]; then
      port="${port_arg}"
    else
      port="$(sed -n 's/^PORT=//p' "${env_file}" | tail -n1 | tr -d '\r')"
      port="${port:-5174}"
    fi
    if [ -n "${host_arg}" ]; then
      host="${host_arg}"
    else
      host="$(sed -n 's/^HOST=//p' "${env_file}" | tail -n1 | tr -d '\r')"
      host="${host:-0.0.0.0}"
    fi

    # Rewrite only HOST/PORT lines when an explicit arg asks for a change.
    if [ -n "${port_arg}" ] || [ -n "${host_arg}" ]; then
      if grep -q '^HOST=' "${env_file}"; then
        sed -i "s|^HOST=.*|HOST=${host}|" "${env_file}"
      else
        echo "HOST=${host}" >> "${env_file}"
      fi
      if grep -q '^PORT=' "${env_file}"; then
        sed -i "s|^PORT=.*|PORT=${port}|" "${env_file}"
      else
        echo "PORT=${port}" >> "${env_file}"
      fi
      env_overridden=1
      echo "[INFO] updated deploy/service.env HOST=${host} PORT=${port} (AUTH_TOKEN unchanged)"
    else
      echo "[INFO] keeping existing deploy/service.env (host=${host} port=${port}, token and credentials preserved)"
    fi
  else
    # Fresh random AUTH_TOKEN, only written here (mode 600, git-ignored) and
    # printed once below; never hardcoded in this tracked script.
    if command -v openssl >/dev/null 2>&1; then
      auth_token="$(openssl rand -hex 32)"
    else
      auth_token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    fi

    # Only effective keys are written; model credentials are listed as
    # comments — uncomment and fill when needed, then run: $0 restart
    cat > "${env_file}" <<EOF
# Environment for the mimic-refactorer service (KEY=VALUE, no quotes needed).
# Created once at install; reinstall keeps it, uninstall removes it.
# HOST 0.0.0.0 + AUTH_TOKEN = LAN access (token required).
# Set HOST=127.0.0.1 for local-only access (AUTH_TOKEN may then be empty).
HOST=${host}
PORT=${port}
AUTH_TOKEN=${auth_token}
#
# Model credentials (uncomment to enable):
#ANTHROPIC_API_KEY=
#ANTHROPIC_BASE_URL=
#ANTHROPIC_MODEL=
#OPENAI_API_KEY=
#OPENAI_BASE_URL=
#OPENAI_MODEL=
EOF
    chmod 600 "${env_file}"
    # Keep ownership consistent when the script is run via sudo.
    chown "${SERVICE_USER}:" "${env_file}" 2>/dev/null || true
    echo "[INFO] created deploy/service.env with HOST=${host} PORT=${port} and a random AUTH_TOKEN (mode 600)"
    env_created=1
  fi

  systemctl daemon-reload
  systemctl enable "${SERVICE_NAME}"
  systemctl restart "${SERVICE_NAME}"

  sleep 1
  if ! systemctl is-active --quiet "${SERVICE_NAME}"; then
    echo "[ERROR] service failed to start, recent logs:" >&2
    journalctl -u "${SERVICE_NAME}" -n 20 --no-pager >&2
    exit 1
  fi

  echo ""
  echo "[OK] service installed and started, autostart on boot is enabled."
  echo "     bind:    ${host}:${port}"
  case "${host}" in
    127.*|localhost|::1)
      echo "     URL:     http://127.0.0.1:${port}  (local only)"
      ;;
    0.0.0.0|"")
      local lan_ip
      lan_ip="$(detect_lan_ip)"
      echo "     local:   http://127.0.0.1:${port}"
      echo "     network: http://${lan_ip:-<host-ip>}:${port}  (AUTH_TOKEN required)"
      ;;
    *)
      echo "     URL:     http://${host}:${port}  (AUTH_TOKEN required)"
      ;;
  esac
  if [ "${env_created}" -eq 1 ] && [ -n "${auth_token}" ]; then
    echo "     token:   ${auth_token}"
  fi
  echo "     status:  systemctl status ${SERVICE_NAME}"
  echo "     logs:    $0 logs"
  echo ""
  echo "[NOTE] HOST/PORT/AUTH_TOKEN live in deploy/service.env; edit then '$0 restart'."
  if [ "${env_created}" -eq 1 ]; then
    echo "       save this token now; reinstall keeps the file, only uninstall removes it."
  elif [ "${env_overridden}" -eq 1 ]; then
    echo "       HOST/PORT updated from arguments; AUTH_TOKEN and credentials unchanged."
  else
    echo "       existing config and credentials were preserved by this reinstall."
  fi
}

uninstall_unit() {
  need_root uninstall
  systemctl disable --now "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "${UNIT_PATH}"
  rm -f "${APP_DIR}/deploy/service.env"
  systemctl daemon-reload
  echo "[OK] ${SERVICE_NAME} stopped, disabled and removed (deploy/service.env deleted)."
}

case "${1:-}" in
  install)
    install_unit "${2:-}" "${3:-}"
    ;;
  uninstall)
    uninstall_unit
    ;;
  start)
    sudo systemctl start "${SERVICE_NAME}"
    ;;
  stop)
    sudo systemctl stop "${SERVICE_NAME}"
    ;;
  restart)
    sudo systemctl restart "${SERVICE_NAME}"
    ;;
  status)
    systemctl status "${SERVICE_NAME}" --no-pager
    ;;
  update)
    # Rebuild the static frontend, then restart so backend changes take effect too.
    (cd "${APP_DIR}" && npm run build:web)
    sudo systemctl restart "${SERVICE_NAME}"
    echo "[OK] web/dist rebuilt and ${SERVICE_NAME} restarted."
    ;;
  logs)
    journalctl -u "${SERVICE_NAME}" -n "${2:-100}" -f
    ;;
  *)
    echo "Usage: $0 {install [PORT] [HOST]|uninstall|start|stop|restart|update|status|logs [LINES]}" >&2
    exit 1
    ;;
esac
