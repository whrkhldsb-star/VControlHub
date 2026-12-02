#!/usr/bin/env bash
# Post-deploy smoke test — run after every code/config change.
#
# Usage:
#   bash deploy/smoke-test.sh [EXTERNAL_IP_OR_DOMAIN] [SERVICE_PREFIX]
#   SMOKE_SCOPE=systemd bash deploy/smoke-test.sh "" vcontrolhub
#   SMOKE_SCOPE=http bash deploy/smoke-test.sh your-domain.example vcontrolhub
#
# Scopes:
#   full    — systemd/local checks + public HTTP checks (default, backwards-compatible)
#   systemd — local host checks only; no public reverse-proxy assumptions
#   http    — black-box public HTTP checks only; no systemd/PostgreSQL/port assumptions
set -euo pipefail

TARGET="${1:-}"
SERVICE_PREFIX="${2:-${SERVICE_PREFIX:-}}"
lookup_prefix="${SERVICE_PREFIX:-${APP_SLUG:-vcontrolhub}}"
SMOKE_SCOPE="${SMOKE_SCOPE:-full}"

case "${SMOKE_SCOPE}" in
  full|systemd|http) ;;
  *)
    printf 'Invalid SMOKE_SCOPE=%s (expected full, systemd, or http)\n' "${SMOKE_SCOPE}" >&2
    exit 2
    ;;
esac

run_systemd_checks() { [ "${SMOKE_SCOPE}" = "full" ] || [ "${SMOKE_SCOPE}" = "systemd" ]; }
run_http_checks() { [ "${SMOKE_SCOPE}" = "full" ] || [ "${SMOKE_SCOPE}" = "http" ]; }

# Allow APP_DIR override via env (defaults to /opt/VControlHub for the product
# slug, or /opt/${APP_SLUG} for custom brands; prefers live systemd WorkingDirectory).
if [ -z "${APP_DIR:-}" ]; then
    SMOKE_APP_DIR="$(systemctl show "${lookup_prefix}-next.service" -p WorkingDirectory --value 2>/dev/null || true)"
    if [ "${APP_SLUG:-$lookup_prefix}" = "vcontrolhub" ]; then
      : "${SMOKE_APP_DIR:=/opt/VControlHub}"
    else
      : "${SMOKE_APP_DIR:=/opt/${APP_SLUG:-$lookup_prefix}}"
    fi
else
    SMOKE_APP_DIR="${APP_DIR}"
fi

ENV_FILE="${ENV_FILE:-}"
if [ -z "${ENV_FILE}" ]; then
    if [ -f "${SMOKE_APP_DIR}/.env.runtime" ]; then
        ENV_FILE="${SMOKE_APP_DIR}/.env.runtime"
    else
        ENV_FILE="${SMOKE_APP_DIR}/.env.local"
    fi
fi
if [ -f "${ENV_FILE}" ] || run_systemd_checks; then
    source "$(dirname "${BASH_SOURCE[0]}")/lib/listen-address.sh"
fi
if [ -f "${ENV_FILE}" ]; then
    # Load install-time port/origin overrides so smoke tests match customized installs.
    declare -A listen_overrides=()
    for setting in SERVICE_PREFIX APP_USER NEXT_HOST NEXT_PORT SSH_WS_HOST SSH_WS_PORT; do
        [[ -z ${!setting:-} ]] || listen_overrides[$setting]="${!setting}"
    done
    set -a
    load_install_settings "${ENV_FILE}"
    for setting in "${!listen_overrides[@]}"; do printf -v "$setting" '%s' "${listen_overrides[$setting]}"; done
    set +a
fi
if run_systemd_checks; then
    # systemd sets some listen settings per unit rather than in .env.runtime.
    local_env="${SMOKE_APP_DIR}/.env.local"
    SERVICE_PREFIX="${SERVICE_PREFIX:-$(listen_setting "$local_env" SERVICE_PREFIX)}"
    SERVICE_PREFIX="${SERVICE_PREFIX:-${APP_SLUG:-vcontrolhub}}"
    NEXT_HOST="${NEXT_HOST:-$(listen_setting "$local_env" NEXT_HOST)}"
    NEXT_PORT="${NEXT_PORT:-$(listen_setting "$local_env" NEXT_PORT)}"
    SSH_WS_HOST="${SSH_WS_HOST:-$(listen_setting "$local_env" SSH_WS_HOST)}"
    SSH_WS_PORT="${SSH_WS_PORT:-$(listen_setting "$local_env" SSH_WS_PORT)}"
    NEXT_HOST="${NEXT_HOST:-127.0.0.1}"
    SSH_WS_HOST="${SSH_WS_HOST:-127.0.0.1}"
    NEXT_PORT="${NEXT_PORT:-3000}"
    SSH_WS_PORT="${SSH_WS_PORT:-3001}"
    NEXT_LOGIN_URL="$(web_health_url "$SMOKE_APP_DIR" "$ENV_FILE")"
fi

if [ -z "${TARGET}" ] && [ -n "${SMOKE_TARGET:-}" ]; then
    TARGET="${SMOKE_TARGET}"
fi
if [ -z "${TARGET}" ] && [ -n "${SSH_WS_ALLOWED_ORIGINS:-}" ]; then
    TARGET="$(printf '%s' "${SSH_WS_ALLOWED_ORIGINS}" | tr ',' '\n' | awk '
        /^https?:\/\/[^/]+\.[^/]+/ && !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[?::1)/ && !found {
            sub(/^https?:\/\//, ""); sub(/\/.*/, ""); print; found=1
        }')"
fi
if [ -z "${TARGET}" ] && run_systemd_checks; then
    TARGET="$(ip -4 addr show scope global 2>/dev/null | grep -oP 'inet \K[0-9.]+' | head -1)" || true
fi
[ -z "${TARGET}" ] && TARGET="localhost"

PASS=0
FAIL=0
PROXY_SERVICE="apache2"
PROXY_LABEL="Apache"
PROXY_PUBLIC_URL="http://${TARGET}"
SMOKE_PUBLIC_URL="${SMOKE_PUBLIC_URL:-}"
SMOKE_READY_TIMEOUT_SECONDS="${SMOKE_READY_TIMEOUT_SECONDS:-30}"

if [ -n "${SMOKE_PUBLIC_URL}" ]; then
    PROXY_PUBLIC_URL="${SMOKE_PUBLIC_URL%/}"
    PROXY_LABEL="public HTTP"
elif systemctl list-unit-files caddy.service >/dev/null 2>&1; then
    PROXY_SERVICE="caddy"
    PROXY_LABEL="Caddy"
    PROXY_PUBLIC_URL="https://${TARGET}"
fi

check() {
    local label="$1"
    shift
    if "$@" >/dev/null; then
        printf "  ✅ %s\n" "${label}"
        PASS=$((PASS + 1))
    else
        printf "  ❌ %s\n" "${label}"
        FAIL=$((FAIL + 1))
    fi
}

# URLs and values discovered on the wire are always data, including the chunk
# path extracted from the remote login page. Never parse them as shell syntax.
http_status() {
    local status
    status="$(curl -gsSk --proto '=http,https' --max-time 10 -o /dev/null -w '%{http_code}' -- "$1")" && [[ $status == "$2" ]]
}
unauthenticated_api() {
    local status
    status="$(curl -gsSk --proto '=http,https' --max-time 10 -o "${API_RESPONSE}" -w '%{http_code}' -- "${PROXY_PUBLIC_URL}/api/users")" &&
        [[ $status == 401 ]] && grep -qE '"error"[[:space:]]*:[[:space:]]*"[^"[:space:]]' -- "${API_RESPONSE}"
}
has_listener() {
    local host="$1" port="$2" addresses="" addr family
    case "$host" in
        '*'|*:*|[0-9]*.*) addresses="$host" ;;
        *) addresses="$(getent ahosts "$host" | awk '!seen[$1]++ {print $1}')" || return 1 ;;
    esac
    while IFS= read -r addr; do
        [ -n "$addr" ] || continue
        case "$addr" in *:*) family=-6 ;; *) family=-4 ;; esac
        ss -H -lnt "$family" | awk -v endpoint="$(listener_host "$addr"):$port" -v wildcard="*:$port" -v host="$addr" '
            $4 == endpoint || ((host == "::" || host == "[::]" || host == "0.0.0.0") && $4 == wildcard) { found=1 }
            END { exit !found }' && return 0
    done <<< "$addresses"
    return 1
}
no_public_listener() {
    ss -H -lnt | awk -v port=":${NEXT_PORT}" '
        $4 ~ (port "$") {
            host=tolower($4); sub(port "$", "", host)
            if (host ~ /^\[.*\]$/) host=substr(host, 2, length(host)-2)
            if (host == "::1") next
            sub(/^::ffff:/, "", host)
            if (host !~ /^127\.[0-9]+\.[0-9]+\.[0-9]+$/) exposed=1
        }
        END { exit exposed }'
}
ss_http_listener() { ss -H -lnt | awk '$4 ~ /:80$/ { found=1 } END { exit !found }'; }
allowed_origin() { grep '^SSH_WS_ALLOWED_ORIGINS=' -- "${ENV_FILE}" | grep -F -- "${TARGET}" >/dev/null; }
no_header_match() { ! grep -i -- "$1" "${SECURITY_HEADERS}" >/dev/null; }
csp_contains() { grep -i '^content-security-policy:' -- "${SECURITY_HEADERS}" | grep -F -- "$1" >/dev/null; }
public_status_ready() {
    curl -gsSkf --proto '=http,https' --max-time 2 -- "${PROXY_PUBLIC_URL}/api/status" | grep -E '"overall"\s*:\s*"(healthy|warning|critical)"' >/dev/null
}

wait_for_systemd_readiness() {
    local deadline=$((SECONDS + SMOKE_READY_TIMEOUT_SECONDS))
    local local_code="000"

    while [ "${SECONDS}" -le "${deadline}" ]; do
        local_code="$(curl -gsS -o /dev/null -w '%{http_code}' --max-time 2 -- "$NEXT_LOGIN_URL" 2>/dev/null || true)"
        if [ "${local_code}" = "200" ]; then
            return 0
        fi
        sleep 1
    done

    printf "Timed out after %ss (local /login=%s)" "${SMOKE_READY_TIMEOUT_SECONDS}" "${local_code}"
    return 1
}

wait_for_public_readiness() {
    local deadline=$((SECONDS + SMOKE_READY_TIMEOUT_SECONDS))

    while [ "${SECONDS}" -le "${deadline}" ]; do
        # After TR-053, public /api/status returns {generatedAt, service, summary:{overall}} without literal "healthy"
        # Check that overall field is one of healthy / warning / critical (service is running, not 5xx / 502 dead response)
        if public_status_ready; then
            return 0
        fi
        sleep 1
    done

    printf 'Timed out after %ss (public /api/status)\n' "${SMOKE_READY_TIMEOUT_SECONDS}" >&2
    return 1
}

check_static_assets() {
    local first_js
    first_js="$(curl -gsSkf --proto '=http,https' --max-time 10 -- "${PROXY_PUBLIC_URL}/login" | grep -oP '"/_next/static/chunks/[^"]*\.js"' | sed -n '1{s/"//g;p;}')" || first_js=""
    if [ -n "${first_js}" ]; then
        check "JS chunk" http_status "${PROXY_PUBLIC_URL}${first_js}" 200
    else
        printf "  ⚠️  No JS chunks found in HTML\n"
    fi
}

echo "═══════════════════════════════════════════════"
echo " 🚀 Post-Deploy Smoke Test — Scope: ${SMOKE_SCOPE} — Target: ${TARGET}"
echo "═══════════════════════════════════════════════"
echo ""

if run_systemd_checks; then
    echo "── 1. System Services ──"
    check "${SERVICE_PREFIX}-next service"   systemctl is-active -- "${SERVICE_PREFIX}-next"
    check "${SERVICE_PREFIX}-worker service" systemctl is-active -- "${SERVICE_PREFIX}-worker"
    check "${SERVICE_PREFIX}-ssh-ws service" systemctl is-active -- "${SERVICE_PREFIX}-ssh-ws"
    if run_http_checks && [ -z "${SMOKE_PUBLIC_URL}" ]; then
        check "${PROXY_LABEL} service" systemctl is-active -- "${PROXY_SERVICE}"
    elif run_http_checks; then
        printf "  ⚠️  Explicit SMOKE_PUBLIC_URL set; skipping local reverse-proxy service check\n"
    fi
    if systemctl list-unit-files postgresql.service >/dev/null 2>&1; then
        check "PostgreSQL service" systemctl is-active postgresql
    else
        printf "  ⚠️  PostgreSQL service not installed locally; assuming external database\n"
    fi

    echo ""
    echo "── 1b. Local Readiness Wait ──"
    check "Next.js local login ready" wait_for_systemd_readiness

    echo ""
    echo "── 2. Port Binding ──"
    check "Next.js on ${NEXT_HOST}:${NEXT_PORT}" has_listener "$NEXT_HOST" "$NEXT_PORT"
    check "SSH-WS on ${SSH_WS_HOST}:${SSH_WS_PORT}" has_listener "$SSH_WS_HOST" "$SSH_WS_PORT"
    probe_env=(
        SSH_WS_HOST="${SSH_WS_HOST:-}"
        SSH_WS_PORT="${SSH_WS_PORT:-}"
        SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"
        NODE_ENV="${NODE_ENV:-production}"
    )
    [ -n "${SSH_GATEWAY_CHECK_URL:-}" ] && probe_env+=(SSH_GATEWAY_CHECK_URL="${SSH_GATEWAY_CHECK_URL}")
    [ -n "${SSH_GATEWAY_CHECK_WAIT_MS:-}" ] && probe_env+=(SSH_GATEWAY_CHECK_WAIT_MS="${SSH_GATEWAY_CHECK_WAIT_MS}")
    if [[ ${EUID} == 0 && ${APP_USER:-vcontrolhub} != root ]]; then
        check "SSH gateway WebSocket routing and authentication" runuser -u "${APP_USER:-vcontrolhub}" -- env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"
    else
        check "SSH gateway WebSocket routing and authentication" env "${probe_env[@]}" node "${SMOKE_APP_DIR}/scripts/check-ssh-gateway.mjs"
    fi
    if run_http_checks; then
        check "${PROXY_LABEL} on *:80" ss_http_listener
    fi

    echo ""
    echo "── 3. Local HTTP Response ──"
    check "Login page (${NEXT_HOST})" http_status "$NEXT_LOGIN_URL" 200

    echo ""
    echo "── 4. Local Security ──"
    check "No direct public Next.js access" no_public_listener

    echo ""
    echo "── 5. SSH-WS Proxy ──"
    check "SSH-WS service running" systemctl is-active -- "${SERVICE_PREFIX}-ssh-ws"
    check "SSH_WS_SECRET configured" grep -q '^SSH_WS_SECRET=..' -- "${ENV_FILE}"
    if [ -n "${TARGET}" ] && [ -f "${ENV_FILE}" ]; then
        check "SSH_WS_ALLOWED_ORIGINS has target" allowed_origin
    fi
fi

if run_http_checks; then
    echo ""
    echo "── 6. Public HTTP Readiness ──"
    check "Public API /api/status ready" wait_for_public_readiness

    echo ""
    echo "── 7. Public HTTP Response ──"
    check "Login page (via ${PROXY_LABEL})" http_status "${PROXY_PUBLIC_URL}/login" 200
    check "API /api/status" public_status_ready
    smoke_tmp="$(mktemp -d)"
    trap 'rm -rf -- "$smoke_tmp"' EXIT
    API_RESPONSE="$smoke_tmp/api-users"
    check "API auth blocks unauth" unauthenticated_api
    check "Root redirects" http_status "${PROXY_PUBLIC_URL}/" 307

    echo ""
    echo "── 8. Static Assets ──"
    check_static_assets

    echo ""
    echo "── 9. Public Security Headers ──"
    SECURITY_HEADERS="$smoke_tmp/headers"
    curl -gsSk --proto '=http,https' --max-time 10 -D "${SECURITY_HEADERS}" -o /dev/null -- "${PROXY_PUBLIC_URL}/login" || true
    check "Security headers present" grep -i X-Content-Type-Options -- "${SECURITY_HEADERS}"
    check "Frame header is not DENY" no_header_match '^x-frame-options:.*DENY'
    check "Preview CSP allows same-origin media" csp_contains "media-src 'self' blob:"
    check "Preview CSP allows frames" csp_contains "frame-src 'self'"
    check "Preview CSP avoids external Office frames" no_header_match 'view.officeapps.live.com'
fi

echo ""
echo "═══════════════════════════════════════════════"
if [ "${FAIL}" -eq 0 ]; then
    echo " ✅ ALL ${PASS} CHECKS PASSED"
else
    echo " ❌ ${FAIL} FAILED, ${PASS} PASSED"
    echo " ⚠️  Do NOT proceed — fix failures above first!"
    exit 1
fi
echo "═══════════════════════════════════════════════"
