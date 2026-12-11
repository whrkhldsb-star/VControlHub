#!/usr/bin/env bash
# Deployment health/check script for VControlHub.
# Safe to run on production hosts. It does not print secret values.

set -euo pipefail

APP_DIR="${APP_DIR:-}"
if [ -z "${APP_DIR}" ]; then
  APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
DEFAULT_APP_NAME="$(basename "${APP_DIR}" | tr '[:upper:]' '[:lower:]')"
APP_NAME="${APP_NAME:-${APP_SLUG:-${DEFAULT_APP_NAME}}}"
APP_SLUG="${APP_SLUG:-${APP_NAME}}"
SERVICE_PREFIX="${SERVICE_PREFIX:-${APP_SLUG}}"
if command -v systemctl >/dev/null 2>&1; then
  DETECTED_APP_DIR="$(systemctl show "${SERVICE_PREFIX}-next.service" -p WorkingDirectory --value 2>/dev/null || true)"
  [ -n "${DETECTED_APP_DIR}" ] && APP_DIR="${DETECTED_APP_DIR}"
fi
ENV_FILE="${ENV_FILE:-}"
if [ -z "${ENV_FILE}" ]; then
  if [ -f "${APP_DIR}/.env.runtime" ]; then
    ENV_FILE="${APP_DIR}/.env.runtime"
  else
    ENV_FILE="${APP_DIR}/.env.local"
  fi
fi
source "$(dirname "${BASH_SOURCE[0]}")/lib/listen-address.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/release-paths.sh"
SSH_WS_HOST="${SSH_WS_HOST:-127.0.0.1}"
CHECK_PUBLIC_URL="${CHECK_PUBLIC_URL:-}"
RUN_NPM_CHECKS="${RUN_NPM_CHECKS:-0}"
SKIP_LIVE_CHECKS="${SKIP_LIVE_CHECKS:-0}"

log() { printf '\033[1;32m[check]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[check]\033[0m %s\n' "$*" >&2; }
fail() { printf '\033[1;31m[check]\033[0m %s\n' "$*" >&2; exit 1; }
have_cmd() { command -v "$1" >/dev/null 2>&1; }

UNSAFE_PRODUCTION_FLAGS=(
  ENABLE_DEMO_FALLBACK
  AUTH_DEMO_FALLBACK
  SERVER_DEMO_FALLBACK
  STORAGE_DEMO_FALLBACK
  COMMAND_DEMO_FALLBACK
  SEED_DEMO_DATA
)

reject_unsafe_production_flags() {
  local flag
  for flag in "${UNSAFE_PRODUCTION_FLAGS[@]}"; do
    [ "${!flag:-false}" != "true" ] || fail "${flag}=true is unsafe for production"
  done
}

log "APP_DIR=${APP_DIR}"
[ -d "${APP_DIR}" ] || fail "APP_DIR does not exist"
[ -f "${ENV_FILE}" ] || fail "Missing environment file: ${ENV_FILE}"

# Keep runtime secrets unexported in this shell so optional npm checks/build
# never inherit DATABASE_URL or signing keys; subshells export only what they need.
load_install_settings "${ENV_FILE}"

# The runtime env file leaves the ports out (systemd sets them per unit), so a
# custom port was checked as 3000. Take them from the install's .env.local
# when they were not given to this run.
health_url="$(web_health_url "${APP_DIR}" "${ENV_FILE}")"
[ -n "${SSH_WS_PORT:-}" ] || SSH_WS_PORT="$(listen_setting "${APP_DIR}/.env.local" SSH_WS_PORT)"
SSH_WS_PORT="${SSH_WS_PORT:-3001}"

for required in DATABASE_URL AUTH_SESSION_SECRET ADMIN_INITIAL_PASSWORD SSH_WS_SECRET ENCRYPTION_KEY STORAGE_DIRECT_ACCESS_SECRET; do
  [ -n "${!required:-}" ] || fail "${required} is missing"
done
[ "${#AUTH_SESSION_SECRET}" -ge 32 ] || fail "AUTH_SESSION_SECRET is shorter than 32 characters"
reject_unsafe_production_flags

for d in storage tmp uploads downloads backups logs; do
  [ -d "${APP_DIR}/${d}" ] || fail "Missing runtime directory: ${APP_DIR}/${d}"
done

[ -f "${APP_DIR}/dist/server.js" ] || fail "Missing runtime bundle: ${APP_DIR}/dist/server.js"
[ -f "${APP_DIR}/dist/worker.js" ] || fail "Missing worker runtime bundle: ${APP_DIR}/dist/worker.js"
[ -f "${APP_DIR}/dist/ssh-ws-proxy.js" ] || fail "Missing SSH-WS runtime bundle: ${APP_DIR}/dist/ssh-ws-proxy.js"

if [ "${SKIP_LIVE_CHECKS}" != "1" ]; then
  if have_cmd systemctl; then
    for svc in "${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service"; do
      if systemctl list-unit-files "$svc" >/dev/null 2>&1; then
        systemctl is-active --quiet "$svc" && log "$svc active" || fail "$svc is not active"
      else
        warn "$svc is not installed"
      fi
    done
  fi

  if have_cmd curl; then
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "${health_url}" || true)"
    [ "$code" = "200" ] || fail "Local /login returned HTTP ${code:-000}"
    log "Local /login HTTP 200"

    CHECK_APP_USER="${APP_USER:-}"
    if [ -z "${CHECK_APP_USER}" ] && have_cmd systemctl; then
      CHECK_APP_USER="$(systemctl show "${SERVICE_PREFIX}-next.service" -p User --value 2>/dev/null || true)"
    fi
    probe_env=()
    if [ -n "${CHECK_PUBLIC_URL}" ]; then
      public_origin="$(node -e 'try { const u = new URL(process.argv[1]); if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) process.exit(1); process.stdout.write(u.origin) } catch { process.exit(1) }' -- "${CHECK_PUBLIC_URL}")" || fail "CHECK_PUBLIC_URL must be an HTTP(S) URL without credentials"
      probe_env+=("SSH_GATEWAY_CHECK_ORIGIN=${public_origin}")
    fi
    if [ "${EUID}" -eq 0 ] && [ -n "${CHECK_APP_USER}" ] && [ "${CHECK_APP_USER}" != "root" ] && have_cmd runuser; then
      ( set -a; load_install_settings "${ENV_FILE}"; set +a; runuser -u "${CHECK_APP_USER}" -- env SSH_WS_HOST="${SSH_WS_HOST:-127.0.0.1}" SSH_WS_PORT="${SSH_WS_PORT:-3001}" SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}" "${probe_env[@]}" node "${APP_DIR}/scripts/check-ssh-gateway.mjs" ) || fail "SSH gateway functional check failed"
    else
      ( set -a; load_install_settings "${ENV_FILE}"; set +a; env "${probe_env[@]}" node "${APP_DIR}/scripts/check-ssh-gateway.mjs" ) || fail "SSH gateway functional check failed"
    fi

    if [ -n "${CHECK_PUBLIC_URL}" ]; then
      code="$(curl -k -sS -o /dev/null -w '%{http_code}' --max-time 15 "${CHECK_PUBLIC_URL%/}/login" || true)"
      [ "$code" = "200" ] || fail "Public /login returned HTTP ${code:-000}"
      [ "$code" = "200" ] && log "Public /login HTTP 200"
    fi
  fi
else
  warn "Skipping live service and HTTP checks (SKIP_LIVE_CHECKS=1)"
fi

if [ "${RUN_NPM_CHECKS}" = "1" ]; then
  cd "${APP_DIR}"
  log "Running npm verification checks"
  npm run prisma:generate
  npm run typecheck
  npm run lint
  npm test
  with_public_build_env "${APP_DIR}" "${ENV_FILE}" npm run build
fi

log "Check completed"
