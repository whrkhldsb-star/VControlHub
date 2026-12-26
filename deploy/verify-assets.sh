#!/usr/bin/env bash
# Validate deployment templates/assets without requiring a live install.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
NODE_BIN="$(command -v node)"

[ -x "${NODE_BIN}" ] || { echo "node executable not found" >&2; exit 1; }

for script in "${ROOT}"/*.sh "${ROOT}"/deploy/*.sh "${ROOT}"/deploy/lib/*.sh "${ROOT}"/scripts/*.sh; do
  bash -n "${script}"
done

# Every unit as the installer and the upgrade render it for an installation with the usual values: an upgrade stops
# before it changes anything when systemd refuses one of them.
warn() { printf '%s\n' "$*" >&2; }
fail() { warn "$*"; exit 1; }
source "${ROOT}/deploy/lib/listen-address.sh"
source "${ROOT}/deploy/lib/quick-service-paths.sh"
source "${ROOT}/deploy/lib/render-host.sh"
(
  APP_DIR=/opt/VControlHub APP_SLUG=vcontrolhub SITE_NAME=VControlHub SERVICE_PREFIX=vcontrolhub APP_USER=vcontrolhub
  ENV_FILE=/opt/VControlHub/.env.local RUNTIME_ENV_FILE=/opt/VControlHub/.env.runtime NEXT_PORT=3000 SSH_WS_PORT=3001 SKIP_DOCKER=0
  render_units "${ROOT}/deploy/systemd" "${TMP_DIR}" "${NODE_BIN}" /usr/local/bin:/usr/bin:/bin
)
for unit in next.service worker.service ssh-ws.service aria2.service backup.service backup.timer; do
  [ -s "${TMP_DIR}/vcontrolhub-${unit}" ] || fail "vcontrolhub-${unit} was not rendered"
done
grep -q '^ExecStart=/usr/bin/rclone mount' "${ROOT}/deploy/systemd/rclone-alist.service.example"
systemd-analyze verify "${TMP_DIR}"/*

if command -v caddy >/dev/null 2>&1; then
  caddy validate --config "${ROOT}/deploy/Caddyfile.example" --adapter caddyfile
else
  echo "caddy not installed; skipping Caddyfile validate"
fi

compose_env=(
  POSTGRES_PASSWORD=verify
  AUTH_SESSION_SECRET=verify_session_secret_0123456789abcdef
  ADMIN_INITIAL_PASSWORD=verify_admin_password
  ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  SSH_WS_SECRET=verify_ssh_secret_0123456789abcdef
)
if docker compose version >/dev/null 2>&1; then
  env "${compose_env[@]}" docker compose -f "${ROOT}/docker-compose.yml" config >/dev/null
elif command -v docker-compose >/dev/null 2>&1; then
  env "${compose_env[@]}" docker-compose -f "${ROOT}/docker-compose.yml" config >/dev/null
else
	# Keep CI/fresh-host checks meaningful even when the Docker Compose plugin
	# is not installed yet. This validates YAML plus the deployment contract;
	# native `docker compose config` remains preferred when available.
	node "${ROOT}/scripts/validate-compose.mjs" "${ROOT}/docker-compose.yml"
fi

echo "deploy-assets-ok"
