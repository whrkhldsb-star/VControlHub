#!/usr/bin/env bash
# Portable one-command installer/deployer.
# Tested target: Debian/Ubuntu systemd host. Re-runnable and safe for upgrades.

set -euo pipefail

slugify() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

pg_identifier_from_slug() {
  # PostgreSQL user/database names are later used as unquoted identifiers in
  # psql commands. Keep the default derived identifiers portable even when an
  # operator chooses an APP_SLUG containing dashes (valid for services/paths but
  # invalid unquoted in PostgreSQL). Explicit PG_DB_NAME/PG_DB_USER values are
  # still honored as-is for advanced installs.
  local ident
  ident="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9_]+/_/g; s/^_+//; s/_+$//')"
  [ -n "${ident}" ] || ident="vcontrolhub"
  case "${ident}" in
    [0-9]*) ident="app_${ident}" ;;
  esac
  printf '%s' "${ident}"
}

APP_NAME="${APP_NAME:-VControlHub}"
APP_SLUG="${APP_SLUG:-$(slugify "${APP_NAME}")}"
[ -n "${APP_SLUG}" ] || APP_SLUG="vcontrolhub"
SITE_NAME="${SITE_NAME:-${APP_NAME}}"
SERVICE_PREFIX="${SERVICE_PREFIX:-${APP_SLUG}}"
# Canonical production path is /opt/VControlHub (capital VC). Keep lowercase
# APP_SLUG for systemd service names, cookies, and DB identifiers.
if [ -z "${APP_DIR:-}" ]; then
  if [ "${APP_SLUG}" = "vcontrolhub" ]; then
    APP_DIR="/opt/VControlHub"
  else
    APP_DIR="/opt/${APP_SLUG}"
  fi
fi
APP_USER_EXPLICIT="${APP_USER+x}"
DESTDIR="${DESTDIR:-}"
APP_USER="${APP_USER:-${APP_SLUG}}"
if [ "${SKIP_SYSTEMD:-0}" != "1" ] && [ -z "${DESTDIR:-}" ]; then
  case "${APP_DIR}" in
    /root|/root/*|/home|/home/*|/run/user|/run/user/*)
      printf 'Refusing APP_DIR=%s: systemd units enforce ProtectHome=true (which hides /root and /home even for root). Install under /opt/<slug> or another non-home path.\n' "${APP_DIR}" >&2
      exit 1
      ;;
  esac
fi
DOMAIN="${DOMAIN:-}"
NODE_VERSION_MAJOR="${NODE_VERSION_MAJOR:-22}"
NEXT_HOST="${NEXT_HOST:-127.0.0.1}"
NEXT_PORT="${NEXT_PORT:-3000}"
SSH_WS_HOST="${SSH_WS_HOST:-127.0.0.1}"
SSH_WS_PORT="${SSH_WS_PORT:-3001}"
ENV_FILE="${ENV_FILE:-${APP_DIR}/.env.local}"
RUNTIME_ENV_FILE="${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}"
ENV_TEMPLATE="${ENV_TEMPLATE:-${APP_DIR}/deploy/env.production.example}"
SKIP_PACKAGES="${SKIP_PACKAGES:-0}"
SKIP_DOCKER="${SKIP_DOCKER:-0}"
SKIP_CADDY="${SKIP_CADDY:-0}"
SKIP_DB_SETUP="${SKIP_DB_SETUP:-0}"
PG_AUTO_SETUP="${PG_AUTO_SETUP:-1}"
PG_DB_NAME="${PG_DB_NAME:-$(pg_identifier_from_slug "${APP_SLUG}")}"
PG_DB_USER="${PG_DB_USER:-$(pg_identifier_from_slug "${APP_SLUG}")}"
PG_DB_PASSWORD="${PG_DB_PASSWORD:-}"
PG_DB_PASSWORD_OVERRIDE="${PG_DB_PASSWORD}"
DATABASE_URL_OVERRIDE="${DATABASE_URL:-}"
STORAGE_ROOT_OVERRIDE="${STORAGE_ROOT:-}"
BACKUP_DIR_OVERRIDE="${BACKUP_DIR:-}"
ARIA2_RPC_DIR_OVERRIDE="${ARIA2_RPC_DIR:-}"
if [ "${APP_SLUG}" != "vcontrolhub" ]; then
  [ "${STORAGE_ROOT_OVERRIDE}" != "/var/lib/vcontrolhub/storage" ] || STORAGE_ROOT_OVERRIDE=""
  [ "${BACKUP_DIR_OVERRIDE}" != "/var/backups/vcontrolhub" ] || BACKUP_DIR_OVERRIDE=""
  [ "${ARIA2_RPC_DIR_OVERRIDE}" != "/var/lib/vcontrolhub/aria2" ] || ARIA2_RPC_DIR_OVERRIDE=""
fi
SKIP_SEED="${SKIP_SEED:-0}"
SKIP_RESTART="${SKIP_RESTART:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"
SKIP_SYSTEMD="${SKIP_SYSTEMD:-0}"
REPO_URL="${REPO_URL:-}"
SOURCE_DIR="${SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() { printf '\033[1;32m[%s]\033[0m %s\n' "$(date -Iseconds)" "$*"; }
warn() { printf '\033[1;33m[%s]\033[0m %s\n' "$(date -Iseconds)" "$*" >&2; }
fail() { printf '\033[1;31m[%s]\033[0m %s\n' "$(date -Iseconds)" "$*" >&2; exit 1; }
need_root() {
 local uid
 [ -n "${DESTDIR}" ] && return 0
 uid="$(id -u 2>/dev/null || printf '1')"
 [ "${uid}" = "0" ] || fail "Please run as root (or via sudo)."
}
have_cmd() { command -v "$1" >/dev/null 2>&1; }

QUICK_SERVICE_PATHS_LIB="${SCRIPT_DIR}/lib/quick-service-paths.sh"
[ -r "${QUICK_SERVICE_PATHS_LIB}" ] || fail "Missing Quick Service path inventory: ${QUICK_SERVICE_PATHS_LIB}"
# shellcheck disable=SC1090
source "${QUICK_SERVICE_PATHS_LIB}"
source "${SCRIPT_DIR}/lib/release-paths.sh"
source "${SCRIPT_DIR}/lib/listen-address.sh"
# shellcheck source=deploy/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
source "${SCRIPT_DIR}/lib/render-host.sh"

sql_literal() {
  printf '%s' "$1" | sed "s/'/''/g"
}

run_as_postgres() {
  # sudo preserves the caller's working directory. Fresh installs are commonly
  # launched from /root, which postgres cannot traverse, so use a neutral cwd.
  (cd / && sudo -u postgres env -i PATH="/usr/bin:/bin" PGHOST=/var/run/postgresql PGPORT=5432 PGDATABASE=postgres "$@")
}

urlencode() {
  python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
}

set_env_var() {
 local name="$1" value="${2:-}" escaped
 escaped="$(shell_escape_sed_replacement "${value}")"
 if grep -q "^${name}=" "${ENV_FILE}" 2>/dev/null; then
 sed -i "s|^${name}=.*|${name}=\"${escaped}\"|g" "${ENV_FILE}"
 else
 printf '%s="%s"\n' "${name}" "${value}" >> "${ENV_FILE}"
 fi
}

remove_env_var() {
 local name="$1"
 [ -f "${ENV_FILE}" ] || return 0
 sed -i "/^${name}=/d" "${ENV_FILE}"
}

print_usage() {
 cat <<EOF
Usage: sudo ./install.sh [--prebuilt | --show-credentials]

Options:
  --prebuilt           Require a verified Linux bundle (also detected automatically).
  --show-credentials   Print credentials saved during the first install and exit.
  -h, --help           Show this help.

Common fresh install:
  curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | sudo DOMAIN=your.example.com bash

Important variables:
  APP_DIR=/opt/VControlHub        Installation directory (default for APP_SLUG=vcontrolhub)
  APP_SLUG=vcontrolhub            App slug, systemd/cookie/storage identifier
  SERVICE_PREFIX=vcontrolhub      systemd service prefix
  DOMAIN=your.example.com         Public domain for reverse proxy/allowed origins
  REPO_URL=https://...            Optional custom Git repository
  SKIP_DOCKER=1                   Skip Docker Engine auto-install/enablement for hosts that do not use Quick Services

After install/upgrade:
  deploy/check.sh
  deploy/smoke-test.sh your.example.com vcontrolhub
  make help                       Shows build/restart/smoke maintenance targets
EOF
}

show_credentials() {
 [ -f "${ENV_FILE}" ] || fail "Credentials file not found: ${ENV_FILE}. Run the installer first, or set APP_DIR/ENV_FILE to the installed app."
 # shellcheck disable=SC1090
 set -a; load_install_settings "${ENV_FILE}"; set +a

 printf 'App directory: %s\n' "${APP_DIR}"
 printf 'Environment file: %s\n' "${ENV_FILE}"
 printf 'Admin username: admin\n'
 printf 'Admin initial password: %s\n' "${ADMIN_INITIAL_PASSWORD:-<missing>}"
 printf 'PostgreSQL database: %s\n' "${PG_DB_NAME}"
 printf 'PostgreSQL username: %s\n' "${PG_DB_USER}"
 printf 'PostgreSQL password: %s\n' "${PG_DB_PASSWORD:-<missing>}"
 printf 'DATABASE_URL: %s\n' "${DATABASE_URL:-<missing>}"
}

resolve_command() {
  local command_name="$1" resolved=""
  resolved="$(command -v "${command_name}" 2>/dev/null || true)"
  [ -n "${resolved}" ] || fail "Required command not found: ${command_name}"
  case "${resolved}" in
    /*) printf '%s\n' "${resolved}" ;;
    *) fail "Required command did not resolve to an absolute path: ${command_name}" ;;
  esac
}

resolve_node_tool() {
  local command_name="$1" resolved="" candidate="" real_path=""

  resolved="$(resolve_command "${command_name}")"
  if [ "${APP_USER}" = "root" ]; then
    printf '%s\n' "${resolved}"
    return 0
  fi

  # Follow symlinks: Hermes often puts `node` on PATH as /usr/local/bin/node ->
  # /root/.hermes/node/bin/node. That path is not under /root/* literally, but the
  # target is unreadable by APP_USER under ProtectHome=true and yields 203/EXEC.
  real_path="$(readlink -f "${resolved}" 2>/dev/null || printf '%s' "${resolved}")"
  case "${resolved}" in
    /root/*)
      ;;
    *)
      case "${real_path}" in
        /root/*) ;;
        *)
          # Both the PATH entry and its symlink target are readable by APP_USER
          # (e.g. a custom Node prefix). Honor the caller's PATH as-is; the
          # root-owned Hermes shim case is handled by the /root/* branches.
          printf '%s\n' "${resolved}"
          return 0
          ;;
      esac
      ;;
  esac

  for candidate in \
    "/usr/bin/${command_name}" \
    "/usr/local/bin/${command_name}" \
    "/bin/${command_name}" \
    "/opt/node/bin/${command_name}"; do
    if [ ! -x "${candidate}" ]; then
      continue
    fi
    real_path="$(readlink -f "${candidate}" 2>/dev/null || printf '%s' "${candidate}")"
    case "${real_path}" in
      /root/*) continue ;;
    esac
    # Skip /usr/local shims that still point under /root (already filtered above).
    printf '%s\n' "${candidate}"
    return 0
  done

  fail "${command_name} resolved to ${resolved} (realpath=${real_path:-unknown}), which is under /root and not executable by APP_USER=${APP_USER}. Install Node.js system-wide (apt install nodejs / NodeSource) or set APP_USER=root for /root deployments."
}

install_docker() {
  [ "${SKIP_PACKAGES}" = "1" ] && { warn "Skipping Docker Engine installation (SKIP_PACKAGES=1); Quick Services will show Docker as unavailable until installed manually."; return; }
  [ "${SKIP_DOCKER}" = "1" ] && { warn "Skipping Docker Engine installation (SKIP_DOCKER=1); Quick Services will show Docker as unavailable until installed manually."; return; }
  [ -n "${DESTDIR}" ] && { warn "Skipping Docker Engine installation for DESTDIR isolated install"; return; }

  log "Checking Docker Engine for Quick Services..."
  if have_cmd docker; then
    log "  ✓ Docker CLI already installed: $(docker --version 2>/dev/null || echo 'present')"
  else
    log "  ✗ Docker missing — installing docker.io"
    apt-get update
    apt-get install -y docker.io
  fi

  if command -v systemctl >/dev/null 2>&1; then
    log "Enabling Docker service for Quick Services"
    systemctl enable --now docker || warn "Docker service could not be started automatically; Quick Services readiness banner will show the Docker error until it is started."
  fi

  if have_cmd docker; then
    if docker info >/dev/null 2>&1; then
      log "  ✓ Docker daemon is running; Quick Services can create containers"
    else
      warn "Docker CLI is installed but daemon is not ready yet. Run: systemctl status docker"
    fi
  fi
}

init_instance_state() {
  # Keep ownership records outside the app-writable checkout, including across staged upgrades.
  local app_path instance_key dir mode docker_id
  app_path="$(realpath -m -- "${APP_DIR}")"
  instance_key="$(printf '%s\0%s' "${APP_SLUG}" "${app_path}" | sha256sum | cut -d' ' -f1)"
  INSTANCE_STATE_DIR="${DESTDIR}/etc/vcontrolhub/instances/${instance_key}"
  for dir in "${DESTDIR}/etc/vcontrolhub" "${DESTDIR}/etc/vcontrolhub/instances" "${INSTANCE_STATE_DIR}"; do
    (umask 077; mkdir -p -- "${dir}")
    [[ -d ${dir} && ! -L ${dir} && "$(stat -c %u -- "${dir}")" == "${EUID}" ]] ||
      fail "Untrusted installer state directory: ${dir}"
    mode="$(stat -c %a -- "${dir}")"
    (( (8#${mode} & 0022) == 0 )) || fail "Writable installer state directory: ${dir}"
  done
  readonly INSTANCE_STATE_DIR
  # Installations on different hosts can have the same slug/path and share a Docker daemon.
  if [[ ! -e ${INSTANCE_STATE_DIR}/docker-instance ]]; then
    docker_id="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
    (umask 077; set -C; printf '%s\n' "${docker_id}" > "${INSTANCE_STATE_DIR}/docker-instance") ||
      [[ -s ${INSTANCE_STATE_DIR}/docker-instance ]]
  fi
}

record_created_data_dir() {
  local path="$1" removal="$2" identity
  [[ -d ${path} && "$(realpath -e -- "${path}")" == "${path}" ]] || return 0
  identity="$(TZ=UTC stat -c '%d:%i:%w' -- "${path}")"
  printf '%s\t%s\t%s\n' "${removal}" "${identity}" "${path}" >> "${INSTANCE_STATE_DIR}/directories"
}

create_data_dir() {
  local path="$1" removal="${2:-tree}"
  [[ "${path}" == /* && "${path}" != *[$'\t\r\n']* ]] || fail "Invalid data directory: ${path}"
  if [[ ! -d ${path} ]]; then
    mkdir -p -- "$(dirname -- "${path}")"
    # Only a successful exclusive mkdir proves who created the leaf. Parents may be shared.
    if mkdir -- "${path}"; then
      [[ ${path} != /srv ]] || return 0
      record_created_data_dir "${path}" "${removal}"
      chown "${APP_USER}:${APP_USER}" "${path}"
      return 0
    fi
    [[ -d ${path} ]] || fail "Could not create data directory: ${path}"
  fi
  # Remember pre-existing boundaries too. A recorded parent must not erase a
  # shared subdirectory when custom storage and backup paths are nested.
  if [[ ${path} != /srv ]] && { [[ ! -f ${INSTANCE_STATE_DIR}/directories ]] ||
     ! cut -f3- "${INSTANCE_STATE_DIR}/directories" | grep -Fx -- "${path}" >/dev/null; }; then
    printf 'retain\t-\t%s\n' "${path}" >> "${INSTANCE_STATE_DIR}/directories"
  fi
}

prepare_quick_service_storage() {
  [ -n "${DESTDIR}" ] && return 0
  [ "${SKIP_DOCKER}" = "1" ] && return 0
  log "Preparing Quick Services Docker data directories"
  local path
  while IFS= read -r path; do
    [ -n "${path}" ] || continue
    # A directory that already exists is left alone. It may hold data that is not ours to re-own (the whole
    # of /srv, terabytes of media for Jellyfin or Immich): a recursive chown on every install and upgrade took
    # long, changed the owner of what other services and containers rely on, and broke images that run as a
    # fixed uid. Only a directory made now is given to the application user.
    create_data_dir "${path}"
  done <<EOF
$(quick_service_host_paths)
EOF
}

add_app_user_to_docker_group() {
  [ -n "${DESTDIR}" ] && return 0
  [ "${SKIP_DOCKER}" = "1" ] && return 0
  [ "${APP_USER}" = "root" ] && return 0
  if getent group docker >/dev/null 2>&1; then
    usermod -aG docker "${APP_USER}" || warn "Could not add ${APP_USER} to docker group; Quick Services may not access Docker until permissions are fixed."
  else
    warn "docker group not found; Quick Services may not access Docker until Docker is installed correctly."
  fi
}

install_packages() {
  [ "${SKIP_PACKAGES}" = "1" ] && { warn "Skipping OS package installation"; return; }

  # Supported package manager: apt only (Debian 12 / Ubuntu LTS).
  # Other distros can still host the app if deps are preinstalled and
  # SKIP_PACKAGES=1 is used, but auto-install of Node/Postgres/Caddy is apt-only.
  if ! have_cmd apt-get; then
    fail "Package auto-install currently supports Debian/Ubuntu (apt-get) only. On other systems, install Node.js ${NODE_VERSION_MAJOR}+, PostgreSQL, git, curl, build tools, and Caddy/Apache yourself, then re-run with SKIP_PACKAGES=1."
  fi
  if ! have_cmd systemctl; then
    fail "systemd is required (systemctl not found). This installer targets Debian/Ubuntu systemd hosts."
  fi

  # ── Phase 1: Check what's already installed ──────────────────────
  local missing_pkgs=()
  log "Checking system dependencies..."

  # Core tools that come from apt. iproute2 provides `ss` and interface
  # inspection utilities used by the installer and traffic dashboard checks.
  for pkg_cmd in "update-ca-certificates:ca-certificates" "curl:curl" "gpg:gnupg" "git:git" "ssh:openssh-client" "sshpass:sshpass" "rsync:rsync" "ss:iproute2" "ip:iproute2" "aria2c:aria2" "ffmpeg:ffmpeg" "make:build-essential" "gcc:build-essential" "python3:python3" "openssl:openssl" "sudo:sudo"; do
    local cmd="${pkg_cmd%%:*}"
    local pkg="${pkg_cmd##*:}"
    [[ ${SKIP_BUILD} != 1 || ${pkg} != build-essential ]] || continue
    if have_cmd "${cmd}"; then
      log "  ✓ ${cmd} already installed"
    else
      missing_pkgs+=("${pkg}")
      log "  ✗ ${cmd} missing — will install ${pkg}"
    fi
  done

  # Install missing apt packages in one batch
  if [ "${#missing_pkgs[@]}" -gt 0 ]; then
    log "Installing ${#missing_pkgs[@]} missing packages: ${missing_pkgs[*]}"
    apt-get update
    apt-get install -y "${missing_pkgs[@]}"
  else
    log "All core apt packages satisfied"
  fi

  # ── Phase 2: Node.js ─────────────────────────────────────────────
  local node_major=0 node_version="" node_path="" node_candidate="" node_real=""
  # Root automation environments often prepend a private Node shim under /root
  # to PATH. Search system locations too, because systemd's ProtectHome=true
  # prevents APP_USER from executing that shim even when /usr/bin/node is valid.
  for node_candidate in "$(command -v node 2>/dev/null || true)" /usr/bin/node /usr/local/bin/node /bin/node /opt/node/bin/node; do
    [ -n "${node_candidate}" ] && [ -x "${node_candidate}" ] || continue
    node_real="$(readlink -f "${node_candidate}" 2>/dev/null || printf '%s' "${node_candidate}")"
    if [ "${APP_USER}" != "root" ]; then
      case "${node_candidate}:${node_real}" in
        /root/*:*|*:/root/*) continue ;;
      esac
    fi
    node_version="$("${node_candidate}" -p 'process.versions.node' 2>/dev/null || echo 0.0.0)"
    node_major="${node_version%%.*}"
    if [ "${node_major}" -ge "${NODE_VERSION_MAJOR}" ] && "${node_candidate}" "${SCRIPT_DIR}/check-node-version.mjs" 2>/dev/null; then
      node_path="${node_candidate}"
      break
    fi
  done
  if [ -n "${node_path}" ]; then
    log "  ✓ Node.js ${node_major} already installed at ${node_path} (≥ ${NODE_VERSION_MAJOR})"
  else
    log "  ✗ Node.js missing, too old, or not service-accessible (found v${node_major:-0}) — installing"
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION_MAJOR}.x" | bash -
    apt-get install -y nodejs
    hash -r
    if [ -x /usr/bin/node ]; then
      log "  ✓ Node.js $(/usr/bin/node -v) installed at /usr/bin/node"
    else
      log "  ✓ Node.js $(node -v) installed"
    fi
  fi

  # ── Phase 3: PostgreSQL ───────────────────────────────────────────
  if [ "${SKIP_DB_SETUP}" = "1" ]; then
    log "  ○ PostgreSQL: skipped (SKIP_DB_SETUP=1)"
  elif have_cmd psql; then
    local pg_ver
    pg_ver="$(psql --version 2>/dev/null | head -1 | grep -oP '\d+\.\d+' || echo 'present')"
    log "  ✓ PostgreSQL already installed: ${pg_ver}"
  else
    log "  ✗ PostgreSQL missing — installing"
    apt-get install -y postgresql postgresql-contrib
    log "  ✓ PostgreSQL installed: $(psql --version 2>/dev/null | head -1)"
  fi
}

prepare_app_user() {
  if [ -n "${DESTDIR}" ]; then
    # DESTDIR runs are isolated installer tests. Never create or mutate host
    # users while rendering into a fake root; the generated unit may still name
    # APP_USER, but ownership/user existence belongs to the live install path.
    mkdir -p "${APP_DIR}"
    return
  fi
  if ! id "${APP_USER}" >/dev/null 2>&1; then
    local nologin_shell
    nologin_shell="$(command -v nologin 2>/dev/null || printf '/bin/false')"
    useradd --system --home "${APP_DIR}" --shell "${nologin_shell}" "${APP_USER}"
  fi
  mkdir -p "${APP_DIR}"
}

is_app_source_tree() {
  [ -f "$1/package.json" ] && [ -f "$1/deploy/install.sh" ] && [ -f "$1/deploy/systemd/vcontrolhub-next.service.example" ] &&
    grep -Eq '"name"[[:space:]]*:[[:space:]]*"(vcontrolhub|whrkhldsb)"' "$1/package.json" 2>/dev/null
}

validate_source_target() {
  local app_real source_real occupied repo_root origin expected_origin
  app_real="$(realpath -m -- "${APP_DIR}")"
  source_real="$(realpath -m -- "${SOURCE_DIR}")"
  if [ -z "${REPO_URL}" ]; then
    is_app_source_tree "${source_real}" || fail "SOURCE_DIR is missing the VControlHub source: ${SOURCE_DIR}"
    if [ "${app_real}" != "${source_real}" ]; then
      case "${app_real}/" in "${source_real}/"*) fail "APP_DIR is inside SOURCE_DIR" ;; esac
      case "${source_real}/" in "${app_real}/"*) fail "SOURCE_DIR is inside APP_DIR" ;; esac
    fi
  fi
  [ ! -L "${APP_DIR}" ] || fail "Refusing symlink APP_DIR=${APP_DIR}"
  [ -e "${APP_DIR}" ] || return 0
  [ -d "${APP_DIR}" ] || fail "APP_DIR is not a directory: ${APP_DIR}"
  occupied="$(find "${app_real}" -mindepth 1 -maxdepth 1 -printf x -quit)" || fail "Cannot inspect APP_DIR=${APP_DIR}"
  [ -n "${occupied}" ] || return 0

  if [ -n "${REPO_URL}" ]; then
    local -a git_app=(git -C "${app_real}")
    repo_root="$("${git_app[@]}" rev-parse --show-toplevel 2>/dev/null)" &&
      [ "${repo_root}" = "${app_real}" ] &&
      origin="$("${git_app[@]}" remote get-url origin 2>/dev/null)" &&
      expected_origin="$("${git_app[@]}" ls-remote --get-url -- "${REPO_URL}" 2>/dev/null)" &&
      { [ "${origin}" = "${expected_origin}" ] || [ "${origin}" -ef "${expected_origin}" ]; } && return 0
  elif is_app_source_tree "${app_real}"; then
    # Earlier archive installations have no .git directory.
    return 0
  fi
  fail "Refusing nonempty APP_DIR=${APP_DIR}; use an empty directory or the matching VControlHub installation."
}

sync_source() {
  log "Syncing application to ${APP_DIR}"
  local source_real app_real target=${1:-${APP_DIR}} cloned=0 rsync_protect=() tar_protect=()
  source_real="$(realpath -m -- "${SOURCE_DIR}")"
  app_real="$(realpath -m -- "${APP_DIR}")"
  if [ -d "${APP_DIR}" ] && [ "${source_real}" = "${app_real}" ]; then
    protect_installed_paths "${app_real}" "${source_real}"
    warn "SOURCE_DIR and APP_DIR are the same (${APP_DIR}); skipping source sync"
  elif [ -n "${REPO_URL}" ]; then
    if [[ ! ${target} -ef ${APP_DIR} ]]; then copy_git_checkout "${target}"; fi
    sync_git_checkout "${target}"
    if [[ ! ${target} -ef ${APP_DIR} ]]; then protect_installed_paths "${app_real}" "${target}"; fi
  else
    protect_installed_paths "${app_real}" "${source_real}"
    # Replace compiled trees together after stopping live services in build_app.
    if have_cmd rsync; then
      # Anchored filters retain runtime data while installing nested source
      # directories such as src/lib/downloads that have the same name.
      rsync -a --delete "${rsync_protect[@]}" --include="/${release_env_template}" --exclude="/${local_env_glob}" \
        --exclude /.git --exclude '/node_modules*' --exclude '/.next*' --exclude '/dist*' --exclude /backups --exclude /storage --exclude /tmp --exclude /uploads --exclude /downloads --exclude /logs \
        --exclude /.cache --exclude /.npm --exclude /coverage --exclude /.playwright-output --exclude /.dast-output --exclude /tsconfig.tsbuildinfo \
        "${SOURCE_DIR}/" "${target}/"
    else
      warn "rsync not found; falling back to tar-based source sync"
      local env_excludes=()
      tar_env_excludes "${SOURCE_DIR}" env_excludes
      (cd "${SOURCE_DIR}" && tar \
        --exclude ./.git --exclude './node_modules*' --exclude './.next*' --exclude './dist*' --exclude ./backups --exclude ./storage --exclude ./tmp --exclude ./uploads --exclude ./downloads --exclude ./logs \
        --exclude ./.cache --exclude ./.npm --exclude ./coverage --exclude ./.playwright-output --exclude ./.dast-output --exclude ./tsconfig.tsbuildinfo "${env_excludes[@]}" "${tar_protect[@]}" \
        -cf - .) | (cd "${target}" && tar -xf -)
    fi
  fi
  local data_dir
  for data_dir in storage tmp uploads downloads backups logs; do
    [[ ! -L ${app_real}/${data_dir} ]] || fail "Unexpected data directory symlink: ${data_dir}"
    if [[ ! ${target} -ef ${APP_DIR} && -d ${target}/${data_dir} ]]; then
      [[ ! -L ${target}/${data_dir} ]] || fail "Unexpected release data symlink: ${data_dir}"
      rm -f -- "${target}/${data_dir}/.gitkeep"
      rmdir -- "${target}/${data_dir}" || fail "Release collides with installed data: ${data_dir}"
    fi
    if [[ ${cloned} == 1 && -d ${app_real}/${data_dir} ]]; then
      # git clone populated tracked placeholders in a previously empty destination.
      record_created_data_dir "${app_real}/${data_dir}" tree
    else
      create_data_dir "${app_real}/${data_dir}"
    fi
    if [[ -z ${DESTDIR:-} ]]; then chown "${APP_USER}:${APP_USER}" "${app_real}/${data_dir}"; fi
  done
}

protect_installed_paths() {
  local top paths=()
  collect_installed_paths "$1" "$2" paths
  for top in "${paths[@]}"; do
    rsync_protect+=("--exclude=/${top}")
    tar_protect+=("--exclude=./${top}")
  done
}

copy_git_checkout() {
  local target=$1 name
  [[ -d ${APP_DIR}/.git && ! -L ${APP_DIR}/.git ]] || fail "Expected an installed Git checkout"
  cp -a -- "${APP_DIR}/.git" "${target}/"
  [[ "$(git -C "${target}" rev-parse --show-toplevel)" -ef ${target} ]] ||
    fail "The copied Git repository uses an external work tree"
  # Copy local edits with their source directory, without snapshotting user data.
  git -C "${APP_DIR}" ls-tree -z --name-only HEAD > "${work}/tracked"
  while IFS= read -r -d '' name; do
    case "${name}" in storage|uploads|downloads|backups|logs|tmp|.next|dist|node_modules) continue ;; esac
    if is_shared_env_path "${name}"; then continue; fi
    [[ ! -e ${APP_DIR}/${name} ]] || cp -a -- "${APP_DIR}/${name}" "${target}/"
  done < "${work}/tracked"
}

sync_git_checkout() {
  local APP_DIR=$1 catalog_path
  if [[ -e ${APP_DIR}/.git ]]; then
    # A previous build may have regenerated the route catalog in place.
    for catalog_path in src/generated/route-catalog.json docs/route-catalog.json; do
      git -C "${APP_DIR}" checkout -q -- "${catalog_path}" 2>/dev/null || true
    done
    if [[ -n ${INSTALL_COMMIT:-} ]]; then
      [[ ${INSTALL_COMMIT} =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]] || fail "Invalid installer commit"
      # A single-branch shallow clone can fetch another branch into FETCH_HEAD
      # without creating its remote-tracking ref. Set it up in the private copy.
      if ! git -C "${APP_DIR}" rev-parse --verify --quiet "${INSTALL_BRANCH}^{commit}" >/dev/null &&
         ! git -C "${APP_DIR}" show-ref --verify --quiet "refs/remotes/origin/${INSTALL_BRANCH}"; then
        git -C "${APP_DIR}" remote set-branches --add origin "${INSTALL_BRANCH}"
        git -C "${APP_DIR}" update-ref "refs/remotes/origin/${INSTALL_BRANCH}" "${INSTALL_COMMIT}"
      fi
      git -C "${APP_DIR}" checkout "${INSTALL_BRANCH}"
      git -C "${APP_DIR}" merge --ff-only "${INSTALL_COMMIT}"
      [[ "$(git -C "${APP_DIR}" rev-parse HEAD)" == "${INSTALL_COMMIT}" ]] || fail "Candidate commit mismatch"
    else
      git -C "${APP_DIR}" pull --ff-only origin
    fi
  else
    git clone -- "${REPO_URL}" "${APP_DIR}"
    cloned=1
  fi
}

write_env_if_missing() {
  if [ ! -f "${ENV_FILE}" ]; then
    if [[ ${ENV_TEMPLATE} == "${APP_DIR}/deploy/env.production.example" ]]; then
      ENV_TEMPLATE="${install_source}/deploy/env.production.example"
    fi
    [ -f "${ENV_TEMPLATE}" ] || ENV_TEMPLATE="${install_source}/.env.example"
    [ -f "${ENV_TEMPLATE}" ] || fail "No environment template found at ${ENV_TEMPLATE} or ${APP_DIR}/.env.example"
    log "Creating ${ENV_FILE} from ${ENV_TEMPLATE}"
    cp "${ENV_TEMPLATE}" "${ENV_FILE}"
    chmod 600 "${ENV_FILE}"
    warn "Created ${ENV_FILE} from template — placeholder secrets will be auto-generated next."
  fi
}

sync_installer_env_overrides() {
 [ -f "${ENV_FILE}" ] || return 0
 # Values supplied to the installer are authoritative for this install. The
 # checked-in env template contains default values for the hosted instance;
 # without syncing these back, sourcing .env.local later can silently override a
 # custom APP_SLUG/PG_DB_NAME/port and make fresh installs target the wrong app.
 set_env_var APP_NAME "${APP_NAME}"
 set_env_var APP_SLUG "${APP_SLUG}"
 set_env_var APP_USER "${APP_USER}"
 set_env_var SERVICE_PREFIX "${SERVICE_PREFIX}"
 set_env_var SITE_NAME "${SITE_NAME}"
 set_env_var NEXT_HOST "${NEXT_HOST}"
 set_env_var HOSTNAME "${NEXT_HOST}"
 set_env_var NEXT_PORT "${NEXT_PORT}"
 set_env_var PORT "${NEXT_PORT}"
 set_env_var SSH_WS_HOST "${SSH_WS_HOST}"
 set_env_var SSH_WS_PORT "${SSH_WS_PORT}"
 set_env_var DOMAIN "${DOMAIN}"
 set_env_var PG_DB_NAME "${PG_DB_NAME}"
 set_env_var PG_DB_USER "${PG_DB_USER}"
 if [[ -n ${DATABASE_URL_OVERRIDE} && ${DATABASE_URL_OVERRIDE} != REPLACE_WITH_DATABASE_URL ]]; then
  set_env_var DATABASE_URL "${DATABASE_URL_OVERRIDE}"
 fi
 # A value given to this run wins; otherwise keep what the env file already
 # says. Re-running the installer from a fresh shell (no overrides exported)
 # used to reset custom data directories to the standard ones.
 local saved_storage_root saved_backup_dir saved_aria2_rpc_dir saved_file_version_dir
 saved_file_version_dir="$(env_file_value FILE_VERSION_DIR)"
 saved_storage_root="$(env_file_value STORAGE_ROOT)"
 saved_backup_dir="$(env_file_value BACKUP_DIR)"
 saved_aria2_rpc_dir="$(env_file_value ARIA2_RPC_DIR)"
 local effective_storage_root="${STORAGE_ROOT_OVERRIDE:-${saved_storage_root:-/var/lib/${APP_SLUG}/storage}}"
 local effective_backup_dir="${BACKUP_DIR_OVERRIDE:-${saved_backup_dir:-/var/backups/${APP_SLUG}}}"
 local effective_aria2_rpc_dir="${ARIA2_RPC_DIR_OVERRIDE:-${saved_aria2_rpc_dir:-/var/lib/${APP_SLUG}/aria2}}"
 set_env_var STORAGE_ROOT "${effective_storage_root}"
 set_env_var BACKUP_DIR "${effective_backup_dir}"
 set_env_var ARIA2_RPC_DIR "${effective_aria2_rpc_dir}"
 # File history: the unit's ReadWritePaths is /var/lib/<slug>, but the application's own default is under the
 # fixed /var/lib/vcontrolhub, which a custom APP_SLUG cannot write. Name the directory explicitly.
 local effective_file_version_dir="${FILE_VERSION_DIR:-${saved_file_version_dir:-/var/lib/${APP_SLUG}/file-versions}}"
 set_env_var FILE_VERSION_DIR "${effective_file_version_dir}"
 export FILE_VERSION_DIR="${effective_file_version_dir}"
 export STORAGE_ROOT="${effective_storage_root}"
 export BACKUP_DIR="${effective_backup_dir}"
 export ARIA2_RPC_DIR="${effective_aria2_rpc_dir}"
 # The magnet/BT relay daemon runs as its own confined systemd unit
 # (${SERVICE_PREFIX}-aria2.service, no access to private networks or cloud
 # metadata). With the flag set the application never spawns a second,
 # unconfined aria2 of its own; without systemd or aria2c it keeps the old
 # self-spawn behaviour.
 if [ -z "${DESTDIR}" ] && [ "${SKIP_SYSTEMD}" != "1" ] && have_cmd systemctl && have_cmd aria2c; then
  set_env_var ARIA2_MANAGED_EXTERNALLY 1
 else
  remove_env_var ARIA2_MANAGED_EXTERNALLY
 fi
 if [ -n "${DOMAIN}" ]; then
  set_env_var NEXT_PUBLIC_APP_PUBLIC_LABEL "${SITE_NAME}"
  set_env_var SSH_WS_ALLOWED_ORIGINS "https://${DOMAIN},http://${DOMAIN}"
 else
  set_env_var NEXT_PUBLIC_APP_PUBLIC_LABEL ""
  remove_env_var SSH_WS_ALLOWED_ORIGINS
  # upgrade.sh exports the previous .env.local before calling us; drop the
  # stale value from this shell too, or auto_generate_env_secrets sees it as
  # already set, never re-detects the IP origins, and the gateway refuses to
  # start after the upgrade with "SSH_WS_ALLOWED_ORIGINS is missing".
  unset SSH_WS_ALLOWED_ORIGINS
 fi
 chmod 600 "${ENV_FILE}"
}

validate_env() {
 [ -f "${ENV_FILE}" ] || fail "Missing ${ENV_FILE}. Create it from deploy/env.production.example first."
 # Re-source .env.local to pick up any values written by auto_generate_env_secrets.
 # shellcheck disable=SC1090
 load_install_settings "${ENV_FILE}"
 require_production_settings "${ENV_FILE}"
 if [ -n "${SSH_WS_ALLOWED_ORIGINS:-}" ] && is_placeholder_value "${SSH_WS_ALLOWED_ORIGINS}"; then
 fail "SSH_WS_ALLOWED_ORIGINS still contains a placeholder in ${ENV_FILE}."
 fi
 if [ -n "${NEXT_PUBLIC_APP_PUBLIC_LABEL:-}" ] && is_placeholder_value "${NEXT_PUBLIC_APP_PUBLIC_LABEL}"; then
 fail "NEXT_PUBLIC_APP_PUBLIC_LABEL still contains a placeholder in ${ENV_FILE}."
 fi
}

auto_generate_env_secrets() {
 [ -f "${ENV_FILE}" ] || return 0
 # shellcheck disable=SC1090
 load_install_settings "${ENV_FILE}"

 local changed=0

 # ── AUTH_SESSION_SECRET ──────────────────────────────────────────
 if is_placeholder_value "${AUTH_SESSION_SECRET:-}" || [ -z "${AUTH_SESSION_SECRET:-}" ]; then
 local secret
 secret="$(openssl rand -base64 48)"
 set_env_var AUTH_SESSION_SECRET "${secret}"
 AUTH_SESSION_SECRET="${secret}"
 log "Auto-generated AUTH_SESSION_SECRET"
 changed=1
 fi

 # ── ADMIN_INITIAL_PASSWORD ───────────────────────────────────────
 if is_placeholder_value "${ADMIN_INITIAL_PASSWORD:-}" || [ -z "${ADMIN_INITIAL_PASSWORD:-}" ]; then
 local admin_pw
 admin_pw="$(openssl rand -base64 24)"
 set_env_var ADMIN_INITIAL_PASSWORD "${admin_pw}"
 ADMIN_INITIAL_PASSWORD="${admin_pw}"
 warn "============================================================"
 warn " Auto-generated ADMIN_INITIAL_PASSWORD (save this!):"
 warn " ${admin_pw}"
 warn "============================================================"
 changed=1
 fi

 # ── NEXT_PUBLIC_APP_PUBLIC_LABEL ─────────────────────────────────
 if is_placeholder_value "${NEXT_PUBLIC_APP_PUBLIC_LABEL:-}"; then
 if [ -n "${SITE_NAME:-}" ]; then
 set_env_var NEXT_PUBLIC_APP_PUBLIC_LABEL "${SITE_NAME}"
 log "Auto-set NEXT_PUBLIC_APP_PUBLIC_LABEL=${SITE_NAME}"
 changed=1
 else
 # No explicit site name — clear the placeholder so validate_env won't reject it
 set_env_var NEXT_PUBLIC_APP_PUBLIC_LABEL ""
 NEXT_PUBLIC_APP_PUBLIC_LABEL=""
 warn "SITE_NAME not set; cleared NEXT_PUBLIC_APP_PUBLIC_LABEL placeholder"
 fi
 fi

 # ── AUTH_SESSION_COOKIE_NAME, ISSUER, AUDIENCE ───────────────────
 if is_placeholder_value "${AUTH_SESSION_COOKIE_NAME:-}" || [ -z "${AUTH_SESSION_COOKIE_NAME:-}" ]; then
 local cookie_name="${APP_SLUG}-session"
 set_env_var AUTH_SESSION_COOKIE_NAME "${cookie_name}"
 log "Auto-set AUTH_SESSION_COOKIE_NAME=${cookie_name}"
 changed=1
 fi

 if is_placeholder_value "${AUTH_SESSION_ISSUER:-}" || [ -z "${AUTH_SESSION_ISSUER:-}" ]; then
 local issuer="${APP_SLUG}"
 set_env_var AUTH_SESSION_ISSUER "${issuer}"
 log "Auto-set AUTH_SESSION_ISSUER=${issuer}"
 changed=1
 fi

 if is_placeholder_value "${AUTH_SESSION_AUDIENCE:-}" || [ -z "${AUTH_SESSION_AUDIENCE:-}" ]; then
 local audience="${APP_SLUG}-console"
 set_env_var AUTH_SESSION_AUDIENCE "${audience}"
 log "Auto-set AUTH_SESSION_AUDIENCE=${audience}"
 changed=1
 fi

 # ── SSH_WS_SECRET, STORAGE_DIRECT_ACCESS_SECRET, ARIA2_RPC_SECRET, ENCRYPTION_KEY ──
 # Signing and encryption keys (ENCRYPTION_KEY protects SSH private keys at rest).
 local key value
 for key in SSH_WS_SECRET STORAGE_DIRECT_ACCESS_SECRET ARIA2_RPC_SECRET ENCRYPTION_KEY; do
 is_placeholder_value "${!key:-}" || continue
 value="$(random_secret 48)"
 set_env_var "${key}" "${value}"
 printf -v "${key}" '%s' "${value}"
 log "Auto-generated ${key}"
 changed=1
 done

 # ── Public browser env guard ─────────────────────────────────────
 # SSH_WS_SECRET is a server-only signing key. Never mirror it into a
 # NEXT_PUBLIC_* variable because those values are bundled into browser code.
 if [ -n "${NEXT_PUBLIC_SSH_WS_SECRET:-}" ]; then
 warn "Removing deprecated NEXT_PUBLIC_SSH_WS_SECRET from ${ENV_FILE}; browser-exposed SSH secrets are not allowed"
 remove_env_var NEXT_PUBLIC_SSH_WS_SECRET
 unset NEXT_PUBLIC_SSH_WS_SECRET
 changed=1
 fi

 # ── SSH_WS_ALLOWED_ORIGINS ────────────────────────────────────────
 # Must include the origin(s) that the browser uses to access the site.
 # When using Apache/Caddy reverse proxy, the browser origin is the
 # external URL (http://IP or https://domain), NOT localhost:3000.
 if is_placeholder_value "${SSH_WS_ALLOWED_ORIGINS:-}" || [ -z "${SSH_WS_ALLOWED_ORIGINS:-}" ]; then
 local ws_origins=""
 if [ -n "${DOMAIN:-}" ]; then
 ws_origins="https://${DOMAIN},http://${DOMAIN}"
 else
 # IP-only deployment — auto-detect external IP
 local ext_ip=""
 ext_ip="$(ip -4 addr show scope global 2>/dev/null | grep -oP 'inet \K[0-9.]+' | head -1)" || true
 [ -z "${ext_ip}" ] && ext_ip="$(curl -fsS --max-time 3 ifconfig.me 2>/dev/null)" || true
 if [ -n "${ext_ip}" ]; then
 ws_origins="http://${ext_ip}"
 fi
 fi
 # Always allow localhost for development / internal health checks
 ws_origins="http://localhost:3000,http://127.0.0.1:3000${ws_origins:+,}${ws_origins}"
 set_env_var SSH_WS_ALLOWED_ORIGINS "${ws_origins}"
 SSH_WS_ALLOWED_ORIGINS="${ws_origins}"
 log "Auto-set SSH_WS_ALLOWED_ORIGINS=${ws_origins}"
 changed=1
 fi

 if [ "${changed}" -eq 1 ]; then
 chmod 600 "${ENV_FILE}"
 fi
}

validate_install_scope() {
  [[ "${APP_SLUG}" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "Unsafe APP_SLUG=${APP_SLUG}"
  # It names the units and reaches sed, as upgrade.sh and uninstall.sh read it.
  [[ "${SERVICE_PREFIX}" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$ ]] || fail "Unsafe SERVICE_PREFIX=${SERVICE_PREFIX}"
  if [ -n "${DESTDIR}" ]; then
    case "${DESTDIR}" in
      /tmp/*|/var/tmp/*) ;;
      *) fail "Refusing to install with DESTDIR=${DESTDIR}. DESTDIR is only for isolated installer tests under /tmp or /var/tmp." ;;
    esac
    [ "${SKIP_RESTART}" = "1" ] || fail "Refusing to install with DESTDIR=${DESTDIR} unless SKIP_RESTART=1. DESTDIR is for isolated installer tests only."
    [ "${INSTALL_SYSTEMD_UNITS:-0}" = "1" ] || fail "Refusing to write systemd units with DESTDIR=${DESTDIR} unless INSTALL_SYSTEMD_UNITS=1. Use isolated unit-render tests only; never export DESTDIR into a live deployment shell."
  fi
  if [ "${SKIP_SYSTEMD}" = "1" ] && [ -z "${DESTDIR}" ]; then
    fail "SKIP_SYSTEMD=1 is only allowed together with DESTDIR for isolated installer tests. Use SKIP_RESTART=1 for live dry-runs."
  fi
  if [ -z "${DESTDIR}" ]; then
    case "${APP_DIR}" in
      /tmp/*|/var/tmp/*) fail "Refusing to install live systemd units from temporary APP_DIR=${APP_DIR}. Use DESTDIR for isolated installer tests." ;;
    esac
  fi
}

create_runtime_dirs() {
  log "Creating runtime directories"
  local storage_root backup_root aria2_root
  if [ -n "${DESTDIR}" ]; then
    storage_root="${STORAGE_ROOT_OVERRIDE:-${DESTDIR}/var/lib/${APP_SLUG}/storage}"
    backup_root="${BACKUP_DIR_OVERRIDE:-${DESTDIR}/var/backups/${APP_SLUG}}"
    aria2_root="${ARIA2_RPC_DIR_OVERRIDE:-${DESTDIR}/var/lib/${APP_SLUG}/aria2}"
  else
    storage_root="${STORAGE_ROOT:-/var/lib/${APP_SLUG}/storage}"
    backup_root="${BACKUP_DIR:-/var/backups/${APP_SLUG}}"
    aria2_root="${ARIA2_RPC_DIR:-/var/lib/${APP_SLUG}/aria2}"
  fi
  # The service user must be able to create things directly under /var/lib/<slug> (the file history lives in
  # file-versions beside storage): made by root alone, the directory was root's and saving over an existing file
  # failed with EACCES.
  local data_root file_versions_root
  if [ -n "${DESTDIR}" ]; then
    data_root="${DESTDIR}/var/lib/${APP_SLUG}"
    file_versions_root="${DESTDIR}/var/lib/${APP_SLUG}/file-versions"
  else
    data_root="/var/lib/${APP_SLUG}"
    file_versions_root="${FILE_VERSION_DIR:-${data_root}/file-versions}"
  fi
  # The runtime root may acquire sibling directories. Remove it only when empty.
  create_data_dir "${data_root}" empty
  local path
  for path in "${storage_root}" "${backup_root}" "${aria2_root}" "${file_versions_root}"; do
    create_data_dir "${path%/}"
  done
}

# Store no credentials. The first line of a local record identifies the socket port,
# cluster, database/role names and the individual catalog OIDs we actually created.
write_database_record() {
  local staged
  staged="$(mktemp "${INSTANCE_STATE_DIR}/.database.XXXXXX")"
  printf '%s\n' "$@" > "${staged}"
  mv -fT -- "${staged}" "${INSTANCE_STATE_DIR}/database"
}

record_external_database() {
  local endpoint
  endpoint="$(VCH_DB_URL="${DATABASE_URL:-}" python3 - <<'PY'
import json, os
from urllib.parse import unquote, urlsplit
try:
    url = urlsplit(os.environ["VCH_DB_URL"])
    endpoint = dict(host=url.hostname, port=url.port if url.port is not None else 5432,
                    database=unquote(url.path.lstrip("/")), role=unquote(url.username or ""))
except ValueError:
    endpoint = {}
print(json.dumps(endpoint))
PY
)"
  write_database_record external "${endpoint}"
}

setup_postgres() {
  local previous="" mode="" old_port="" old_db="" old_role="" old_cluster="" old_db_oid="" old_role_oid=""
  # Preserve symlink components: the service follows the configured pathname on restart.
  local env_path="${ENV_FILE}" runtime_path="${RUNTIME_ENV_FILE}"
  [[ ${env_path} == /* ]] || env_path="${PWD}/${env_path}"
  [[ ${runtime_path} == /* ]] || runtime_path="${PWD}/${runtime_path}"
  if [[ -f ${INSTANCE_STATE_DIR}/database ]]; then
    IFS= read -r previous < "${INSTANCE_STATE_DIR}/database"
    read -r mode old_port old_db old_role old_cluster old_db_oid old_role_oid <<< "${previous}"
  fi
  if [[ -n ${DATABASE_URL:-} && ${DATABASE_URL} != REPLACE_WITH_DATABASE_URL ]]; then
    # Re-running an install keeps its creation receipts. A supplied URL (including
    # loopback) is operator-managed unless it matches our own generated endpoint.
    local generated_endpoint='^postgresql://([a-z_][a-z0-9_]*):[A-Za-z0-9%._~-]+@127\.0\.0\.1:([0-9]+)/([a-z_][a-z0-9_]*)$'
    if [[ ${mode} == local && ${DATABASE_URL} =~ ${generated_endpoint} &&
          ${BASH_REMATCH[1]} == "${old_role}" && ${BASH_REMATCH[2]} == "${old_port}" && ${BASH_REMATCH[3]} == "${old_db}" ]]; then
      write_database_record "${previous}" "${env_path}" "${runtime_path}"
    else
      record_external_database
      warn "Configured DATABASE_URL is operator-managed; preserving it and skipping local PostgreSQL setup"
    fi
    return 0
  fi
  if [[ ${PG_AUTO_SETUP} != 1 || ${SKIP_DB_SETUP} == 1 ]] || ! have_cmd psql; then
    record_external_database
    warn "Skipping PostgreSQL auto-setup"
    return 0
  fi

  [[ ${PG_DB_NAME} =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fail "PG_DB_NAME must be a safe unquoted PostgreSQL identifier: ${PG_DB_NAME}"
  [[ ${PG_DB_USER} =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fail "PG_DB_USER must be a safe unquoted PostgreSQL identifier: ${PG_DB_USER}"

  if ! systemctl is-active --quiet postgresql 2>/dev/null; then
    systemctl start postgresql
    systemctl enable postgresql
  fi

  local cluster user_oid db_oid owned_user=0 owned_db=0
  local -a query=(psql -X -Atq -v ON_ERROR_STOP=1 -c)
  cluster="$(run_as_postgres "${query[@]}" 'SELECT system_identifier FROM pg_control_system()')"
  [[ ${cluster} =~ ^[0-9]+$ ]] || fail "Cannot identify the local PostgreSQL cluster"
  local role_query="SELECT oid FROM pg_roles WHERE rolname='${PG_DB_USER}'"
  local database_query="SELECT oid FROM pg_database WHERE datname='${PG_DB_NAME}'"
  user_oid="$(run_as_postgres "${query[@]}" "${role_query}")"
  db_oid="$(run_as_postgres "${query[@]}" "${database_query}")"
  if [[ ${mode} == local && ${old_cluster} == "${cluster}" && ${old_db} == "${PG_DB_NAME}" && ${old_role} == "${PG_DB_USER}" ]]; then
    [[ -z ${user_oid} || ${user_oid} != "${old_role_oid}" ]] || owned_user="${user_oid}"
    [[ -z ${db_oid} || ${db_oid} != "${old_db_oid}" ]] || owned_db="${db_oid}"
  fi

  local pg_password_sql encoded_pw generated_url
  PG_DB_PASSWORD="${PG_DB_PASSWORD_OVERRIDE:-${PG_DB_PASSWORD}}"
  if [[ -n ${user_oid} && ${owned_user} == 0 && -z ${PG_DB_PASSWORD} ]]; then
    fail "PostgreSQL role ${PG_DB_USER} already exists. Supply its DATABASE_URL or PG_DB_PASSWORD."
  fi
  if [[ -z ${PG_DB_PASSWORD} ]]; then
    PG_DB_PASSWORD="$(openssl rand -hex 24)"
    set_env_var PG_DB_PASSWORD "${PG_DB_PASSWORD}"
  fi
  pg_password_sql="$(sql_literal "${PG_DB_PASSWORD}")"
  if [[ -z ${user_oid} ]]; then
    log "Creating PostgreSQL user ${PG_DB_USER}"
    run_as_postgres "${query[@]}" "CREATE USER ${PG_DB_USER} WITH ENCRYPTED PASSWORD '${pg_password_sql}'"
    owned_user="$(run_as_postgres "${query[@]}" "${role_query}")"
    [[ ${owned_user} =~ ^[1-9][0-9]*$ ]] || fail "Cannot identify newly created PostgreSQL role"
    write_database_record "local 5432 ${PG_DB_NAME} ${PG_DB_USER} ${cluster} ${owned_db} ${owned_user}" "${env_path}" "${runtime_path}"
  elif [[ ${owned_user} != 0 ]]; then
    run_as_postgres "${query[@]}" "ALTER USER ${PG_DB_USER} WITH ENCRYPTED PASSWORD '${pg_password_sql}'"
  fi
  if [[ -z ${db_oid} ]]; then
    log "Creating PostgreSQL database ${PG_DB_NAME}"
    run_as_postgres createdb --owner="${PG_DB_USER}" "${PG_DB_NAME}"
    owned_db="$(run_as_postgres "${query[@]}" "${database_query}")"
    [[ ${owned_db} =~ ^[1-9][0-9]*$ ]] || fail "Cannot identify newly created PostgreSQL database"
  fi
  write_database_record "local 5432 ${PG_DB_NAME} ${PG_DB_USER} ${cluster} ${owned_db} ${owned_user}" "${env_path}" "${runtime_path}"
  encoded_pw="$(urlencode "${PG_DB_PASSWORD}")"
  generated_url="postgresql://${PG_DB_USER}:${encoded_pw}@127.0.0.1:5432/${PG_DB_NAME}"
  set_env_var DATABASE_URL "${generated_url}"
  DATABASE_URL="${generated_url}"
}

prepare_install_candidate() {
  work="$(mktemp -d "${APP_DIR}/.vch-install.XXXXXXXX")"
  candidate="${work}/new" old="${work}/old" publishing=() retiring=() runtime_written=0
  mkdir -- "${candidate}"
}

save_install_settings() {
  if [[ -z ${work} ]]; then prepare_install_candidate; fi
  # Only a reinstall has previous settings to recover. Keep credentials that
  # were generated for a new database on a fresh installation.
  if [[ -f ${ENV_FILE} ]]; then
    cp -a -- "${ENV_FILE}" "${work}/install.saved"
    if [[ -f ${INSTANCE_STATE_DIR}/database ]]; then
      cp -a -- "${INSTANCE_STATE_DIR}/database" "${work}/database.saved"
    fi
    restore_settings=1
  fi
}

retire_replaced_files() {
  local name
  if [[ ${SKIP_BUILD} != 1 && -f ${APP_DIR}/prebuilt-manifest.json ]]; then
    retiring+=(prebuilt-manifest.json)
  fi
  if [[ -f ${work}/tracked ]]; then
    # A Git update may delete or rename a top-level file. Only retire files
    # known to the previous commit; leave untracked files and user directories.
    while IFS= read -r -d '' name; do
      if is_shared_env_path "${name}" || [[ ${name} == prebuilt-manifest.json ]]; then continue; fi
      if [[ -f ${APP_DIR}/${name} && ! -L ${APP_DIR}/${name} && ! -e ${candidate}/${name} && ! -L ${candidate}/${name} ]]; then
        retiring+=("${name}")
      fi
    done < "${work}/tracked"
  fi
  for name in "${retiring[@]}"; do mv -T -- "${APP_DIR}/${name}" "${old}/${name}"; done
}

build_app() {
  load_install_settings "${ENV_FILE}"
  if [[ ${SKIP_BUILD} != 1 ]]; then
    log "Installing dependencies and building application"
    check_build_memory
    if ! have_cmd make || ! have_cmd gcc || ! have_cmd python3; then
      [[ ${SKIP_PACKAGES} != 1 ]] || fail "Build requires make, gcc and python3 when using SKIP_PACKAGES=1."
      apt-get install -y build-essential python3
    fi
  fi
  local release=${install_source}
  [[ ${SKIP_BUILD} != 1 ]] || release=${SOURCE_DIR}
  if [[ ${SKIP_BUILD} != 1 || ${SKIP_DB_SETUP} != 1 ]]; then
    stage_dir="$(mktemp -d /var/tmp/vch-build.XXXXXXXX)"
    prepare_release_inputs "${release}" "${stage_dir}"
  fi
  if [[ ${SKIP_BUILD} != 1 ]]; then
    VCONTROLHUB_DEPLOY_BUILD=1 build_release "${stage_dir}"
    release=${stage_dir}
  fi

  # Prepare the entire program before disturbing the running release. Keep the
  # exact dependency tree that generated Prisma Client and no stale Next cache.
  copy_build_artifacts "${release}" "${candidate}"
  verify_build_artifacts "${install_source}" "${candidate}"
  install -d -m 750 -o "${APP_USER}" -g "${APP_USER}" "${candidate}/.next/cache"
  # The SSH gateway runs as a separate DynamicUser.
  chmod o+x "${APP_DIR}"
  chmod -R o+rX "${install_source}/scripts"
  chmod o+r "${install_source}/package.json"
  if [[ ${SKIP_DB_SETUP} != 1 ]]; then
    (cd "${stage_dir}" && with_install_env as_release_builder node deploy/check-upgrade-migrations.mjs)
  fi
  if [[ -f ${RUNTIME_ENV_FILE} ]]; then cp -a -- "${RUNTIME_ENV_FILE}" "${work}/runtime.saved"; fi
  if [[ -z ${DESTDIR} && ${SKIP_SYSTEMD} != 1 ]]; then
    remember_units install
    save_installed_units /etc/systemd/system
    quiesce_units
  else
    cutover=1
  fi
  if [[ ${SKIP_DB_SETUP} != 1 ]]; then
    apply_release_migrations "${stage_dir}"
  fi

  # Keep the installation root, mount points and environment files in place.
  # Only the candidate's top-level entries participate in the switch.
  local path name
  mkdir -- "${old}"
  retire_replaced_files
  for path in "${candidate}"/* "${candidate}"/.[!.]* "${candidate}"/..?*; do
    [[ -e ${path} || -L ${path} ]] || continue
    name=${path##*/}
    if is_shared_env_path "${name}"; then continue; fi
    publishing+=("${name}")
    publish_path "${APP_DIR}/${name}" "${path}" "${old}/${name}"
  done
}

restore_release() {
  local name
  for name in "${publishing[@]}"; do
    restore_path "${APP_DIR}/${name}" "${candidate}/${name}" "${old}/${name}" || return 1
  done
  for name in "${retiring[@]}"; do
    if [[ -f ${old}/${name} ]]; then mv -T -- "${old}/${name}" "${APP_DIR}/${name}" || return 1; fi
  done
  if (( restore_settings )); then
    cp -a -- "${work}/install.saved" "${ENV_FILE}" || return 1
    if [[ -f ${work}/database.saved ]]; then
      cp -a -- "${work}/database.saved" "${INSTANCE_STATE_DIR}/database" || return 1
    fi
  fi
  if (( runtime_written )); then
    if [[ -f ${work}/runtime.saved ]]; then
      cp -a -- "${work}/runtime.saved" "${RUNTIME_ENV_FILE}" || return 1
    else
      rm -f -- "${RUNTIME_ENV_FILE}" || return 1
    fi
  fi
  if [[ -d ${old} ]]; then rmdir -- "${old}" || return 1; fi
}

create_runtime_env_file() {
  [ -f "${ENV_FILE}" ] || fail "Missing ${ENV_FILE}; cannot create ${RUNTIME_ENV_FILE}."
  log "Writing runtime environment file ${RUNTIME_ENV_FILE}"
  python3 - "${ENV_FILE}" "${RUNTIME_ENV_FILE}" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1])
dest = Path(sys.argv[2])
skip = {"PORT", "NEXT_PORT", "SSH_WS_PORT", "HOSTNAME"}
# The service and the migrations must use the same DATABASE_URL and rotation window.
preserve = {"AUTH_SESSION_SECRET", "ENCRYPTION_KEY", "SSH_WS_SECRET", "STORAGE_DIRECT_ACCESS_SECRET", "ADMIN_INITIAL_PASSWORD"}
existing = {}
if dest.exists():
    for line in dest.read_text().splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if key in preserve and value and "CHANGE_ME" not in value and "replace-me" not in value and "your-" not in value.lower():
            existing[key] = value
lines = []
seen = set()
for line in source.read_text().splitlines():
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or "=" not in line:
        lines.append(line)
        continue
    key = line.split("=", 1)[0].strip()
    if key in skip:
        continue
    if key in existing:
        wanted = line.split("=", 1)[1].strip().strip("\"'")
        if wanted and wanted != existing[key].strip("\"'"):
            print(f"WARNING: {key} in {source.name} differs from {dest.name}; the running service keeps the {dest.name} value. "
                  f"Delete the {key} line from {dest.name} to use the new one.", file=sys.stderr)
        lines.append(f"{key}={existing[key]}")
    else:
        lines.append(line)
    seen.add(key)
for key, value in existing.items():
    if key not in seen:
        lines.append(f"{key}={value}")
dest.write_text("\n".join(lines).rstrip() + "\n")
PY
  chmod 600 "${RUNTIME_ENV_FILE}"
  if [[ -z ${DESTDIR} ]]; then
    # The backup service reads the installed files to archive them.
    chown root:"${APP_USER}" "${ENV_FILE}" "${RUNTIME_ENV_FILE}"
    chmod 640 "${ENV_FILE}" "${RUNTIME_ENV_FILE}"
  fi
}

install_caddy_package() {
  if [ "${SKIP_CADDY}" = "1" ]; then
    log " ○ Caddy: skipped (SKIP_CADDY=1); Apache reverse proxy will be used"
  elif [ -z "${DOMAIN}" ]; then
    log " ○ Caddy: skipped (DOMAIN is empty); Apache IP/direct reverse proxy will be used"
  elif have_cmd caddy; then
    log " ✓ Caddy already installed: $(caddy version 2>/dev/null || echo 'present')"
  else
    # Caddy needs ports 80/443. Another server on port 80 may be serving other
    # sites: stopping and disabling it silently was a surprise. Fail
    # with the owner's name unless TAKE_OVER_PORT_80=1 says to take it over.
    if ss -tlnp 2>/dev/null | grep -q ':80\b'; then
      local port80_owner
      port80_owner="$(ss -tlnp 2>/dev/null | grep ':80\b' | head -1 | grep -oP 'users=\(\("\K[^"]+' || true)"
      if [ -n "${port80_owner}" ]; then
        if [ "${TAKE_OVER_PORT_80:-0}" = "1" ]; then
          log "Stopping ${port80_owner} on port 80 to make room for Caddy (TAKE_OVER_PORT_80=1)"
          stop_proxy_owner "${port80_owner}"
        else
          fail "Port 80 is used by ${port80_owner}. Stop it yourself, run with TAKE_OVER_PORT_80=1 to let the installer stop and disable it, or install without DOMAIN to use the IP reverse proxy."
        fi
      fi
    fi
    log " ✗ Caddy missing — installing"
    apt-get update
    # Debian 12+ and Ubuntu 23.04+ ship caddy; older releases (Ubuntu 22.04,
    # Debian 11) need the upstream repository. --batch keeps re-runs from
    # stopping at gpg's overwrite prompt.
    if ! apt-cache policy caddy 2>/dev/null | grep -q 'Candidate: [0-9]'; then
      log "   caddy is not in the distribution repositories — adding the upstream repository"
      curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
      apt-get update
    fi
    if [[ ! -e /etc/caddy/Caddyfile && ! -L /etc/caddy/Caddyfile ]]; then TAKE_OVER_CADDYFILE=1; fi
    apt-get install -y caddy
    log " ✓ Caddy installed: $(caddy version 2>/dev/null || echo 'done')"
  fi
}

install_caddy() {
 [ "${SKIP_CADDY}" = "1" ] && { warn "Skipping Caddy setup"; return; }
 [ -n "${DOMAIN}" ] || { warn "DOMAIN is empty; using Apache IP/direct reverse proxy instead of Caddy"; return; }
 if ! have_cmd caddy; then
  [ "${SKIP_PACKAGES}" = "1" ] && fail "Caddy is required for DOMAIN=${DOMAIN}, but SKIP_PACKAGES=1 and caddy is not installed. Install caddy first or unset SKIP_PACKAGES."
  fail "Caddy is required for DOMAIN=${DOMAIN}, but caddy is not installed. Re-run without SKIP_PACKAGES=1 so install_packages can install it."
 fi
 log "Installing Caddy reverse proxy for ${DOMAIN}"
 mkdir -p "${DESTDIR}/etc/caddy"
 # Re-render the whole file only over this installer's own or one it is told to take over, keeping the last five copies.
 if [ -f "${DESTDIR}/etc/caddy/Caddyfile" ]; then
  grep -Fxq "# Managed by VControlHub installer: ${APP_SLUG}" "${DESTDIR}/etc/caddy/Caddyfile" || [ "${TAKE_OVER_CADDYFILE:-0}" = "1" ] ||
   fail "/etc/caddy/Caddyfile was not written by this installer and may serve other sites, which replacing it would take offline. Re-run with TAKE_OVER_CADDYFILE=1 to replace it anyway: a copy is kept next to it as Caddyfile.bak.<time>, to add those sites back from."
  cp -a "${DESTDIR}/etc/caddy/Caddyfile" "${DESTDIR}/etc/caddy/Caddyfile.bak.$(date +%Y%m%d%H%M%S)"
  ls -1t "${DESTDIR}/etc/caddy/Caddyfile".bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f || true
  log "Previous Caddyfile kept as a .bak copy next to it"
 fi
 install -m 0644 "${APP_DIR}/deploy/Caddyfile.example" "${DESTDIR}/etc/caddy/Caddyfile"
 local escaped_domain next_upstream_host ssh_upstream_host escaped_next escaped_ssh_ws
 escaped_domain="$(shell_escape_sed_replacement "${DOMAIN}")"
 next_upstream_host="$(listener_host "${NEXT_HOST}")"
 ssh_upstream_host="$(listener_host "${SSH_WS_HOST}")"
 escaped_next="$(shell_escape_sed_replacement "${next_upstream_host}:${NEXT_PORT}")"
 escaped_ssh_ws="$(shell_escape_sed_replacement "${ssh_upstream_host}:${SSH_WS_PORT}")"
 # Replace literals into distinct tokens first so swapped ports (e.g. Next on 3001) never collide.
 sed -i \
  -e "s|your-domain.example|${escaped_domain}|g" \
  -e "s|{{APP_SLUG}}|${APP_SLUG}|g" \
  -e "s|127.0.0.1:3000|__VCH_NEXT_UPSTREAM__|g" \
  -e "s|127.0.0.1:3001|__VCH_SSH_WS_UPSTREAM__|g" \
  -e "s|__VCH_NEXT_UPSTREAM__|${escaped_next}|g" \
  -e "s|__VCH_SSH_WS_UPSTREAM__|${escaped_ssh_ws}|g" \
  "${DESTDIR}/etc/caddy/Caddyfile"
 caddy validate --config "${DESTDIR}/etc/caddy/Caddyfile" --adapter caddyfile
 if [ -n "${DESTDIR}" ]; then
  log "Rendered Caddy config under ${DESTDIR}; skipping host caddy enable/port-owner changes"
  return 0
 fi
 systemctl enable caddy
 # Apache/Nginx on 80/443 would keep Caddy from binding. They are only
 # stopped (and disabled) when TAKE_OVER_PORT_80=1; otherwise the
 # installer says what is in the way and stops.
 local other_web
 for other_web in apache2 nginx; do
 if systemctl is-active --quiet "${other_web}" 2>/dev/null; then
 if [ "${TAKE_OVER_PORT_80:-0}" = "1" ]; then
 log "Stopping ${other_web} (Caddy will handle ports 80/443; TAKE_OVER_PORT_80=1)"
 stop_proxy_owner "${other_web}"
 else
 fail "${other_web} is running and would hold ports 80/443. Stop it yourself or re-run with TAKE_OVER_PORT_80=1."
 fi
 fi
 done
}

install_apache() {
 # When SKIP_CADDY=1 or DOMAIN is empty, set up Apache as the reverse proxy.
 # This covers IP-only deployments where no domain/TLS is needed.
 if [ "${SKIP_CADDY}" != "1" ] && [ -n "${DOMAIN}" ]; then
  return 0
 fi
 if ! have_cmd apache2 && ! have_cmd apachectl; then
  [ "${SKIP_PACKAGES}" = "1" ] && fail "Apache is required for IP-only/SKIP_CADDY installs, but SKIP_PACKAGES=1 and apache2 is not installed. Install apache2 first or unset SKIP_PACKAGES."
  log "Apache not found — installing"
  apt-get update
  apt-get install -y apache2
 fi
 log "Installing Apache reverse proxy config"
 if [ -z "${DESTDIR}" ]; then
  a2enmod proxy proxy_http proxy_wstunnel rewrite headers
 fi

 # Determine ServerName: use DOMAIN if set, otherwise auto-detect external IP
 local server_name="${DOMAIN:-}"
 if [ -z "${server_name}" ]; then
  server_name="$(ip -4 addr show scope global 2>/dev/null | grep -oP 'inet \K[0-9.]+' | head -1)" || true
  if [ -z "${server_name}" ]; then
   server_name="$(curl -fsS --max-time 3 ifconfig.me 2>/dev/null)" || true
  fi
  [ -n "${server_name}" ] || fail "Cannot determine server IP for Apache ServerName. Set DOMAIN= or SKIP_CADDY=0."
 fi

 local apache_src="${APP_DIR}/deploy/apache-next-proxy.example.conf"
 [ -f "${apache_src}" ] || fail "Apache template not found: ${apache_src}"
 local apache_dst="${DESTDIR}/etc/apache2/sites-available/next-proxy.conf"
 mkdir -p "$(dirname "${apache_dst}")"

 local escaped_server_name apache_next_host apache_ssh_host escaped_next_host_port escaped_ssh_ws_host_port
 escaped_server_name="$(shell_escape_sed_replacement "${server_name}")"
 apache_next_host="$(listener_host "${NEXT_HOST}")"
 apache_ssh_host="$(listener_host "${SSH_WS_HOST}")"
 escaped_next_host_port="$(shell_escape_sed_replacement "${apache_next_host}:${NEXT_PORT}")"
 escaped_ssh_ws_host_port="$(shell_escape_sed_replacement "${apache_ssh_host}:${SSH_WS_PORT}")"

sed \
  -e "s|{{APP_SLUG}}|${APP_SLUG}|g" \
  -e "s|{{SERVER_NAME}}|${escaped_server_name}|g" \
  -e "s|{{NEXT_HOST}}:{{NEXT_PORT}}|${escaped_next_host_port}|g" \
  -e "s|{{SSH_WS_HOST}}:{{SSH_WS_PORT}}|${escaped_ssh_ws_host_port}|g" \
  "${apache_src}" > "${apache_dst}"
 chmod 0644 "${apache_dst}"

 # Disable default site, enable our proxy site. In DESTDIR mode only render the
 # config file; never mutate host Apache state from an isolated install test.
 if [ -n "${DESTDIR}" ]; then
  log "Rendered Apache config under ${DESTDIR}; skipping host apache enable/configtest"
 else
  if [[ -L /etc/apache2/sites-enabled/000-default.conf ]]; then a2dissite 000-default; fi
  a2ensite next-proxy
  apache2ctl configtest
  systemctl enable apache2
 fi
 log "Apache reverse proxy configured for ${server_name} → ${NEXT_HOST}:${NEXT_PORT} + SSH-WS ${SSH_WS_HOST}:${SSH_WS_PORT}"
}

restart_services() {
 [ "${SKIP_RESTART}" = "1" ] && { warn "Skipping service restart"; return; }
 log "Restarting services"
 started_new=1
 managed_units=("${core_units[@]}")
 systemctl restart "${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service"
 if [ -f "/etc/systemd/system/${SERVICE_PREFIX}-aria2.service" ]; then
  managed_units+=("${SERVICE_PREFIX}-aria2.service")
  systemctl restart "${SERVICE_PREFIX}-aria2.service" || warn "${SERVICE_PREFIX}-aria2.service did not start; magnet/BT relay downloads stay unavailable until it runs (journalctl -u ${SERVICE_PREFIX}-aria2.service)"
 fi
 if wait_for_web "${APP_DIR}" "${RUNTIME_ENV_FILE}"; then
 log " ✓ Next.js is responding on port ${NEXT_PORT}"
 else
 warn "Next.js did not respond on port ${NEXT_PORT} before the readiness deadline; check logs:"
 journalctl --no-pager --lines=30 -u "${SERVICE_PREFIX}-next.service" || true
 fail "Installation failed: Next.js service started but /login never became ready."
 fi
 # An active unit or listening TCP port cannot prove that browser SSH works.
 # Run the dependency-importing probe as APP_USER rather than root.
 run_ssh_gateway_probe "${APP_DIR}" "${APP_USER:-}" || fail "Installation failed: SSH gateway protocol check failed."
 local unit
 for unit in "${core_units[@]}"; do systemctl is-active --quiet "${unit}"; done
 systemctl --no-pager --lines=20 status "${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service" || true
}

install_proxy() {
  if [[ -z ${DESTDIR} ]]; then
    save_proxy_state /etc
    if [[ ${SKIP_PACKAGES} != 1 ]]; then install_caddy_package; fi
  fi
  install_caddy
  install_apache
  if [[ ${SKIP_RESTART} == 1 || -n ${DESTDIR} ]]; then return 0; fi
  proxy_restarted=1
  # Restart Caddy with the newly rendered config. `systemctl reload caddy` fails
  # when Caddy is installed/enabled but not currently running (common after a
  # reboot or first install), so try reload only for an active service and fall
  # back to restart otherwise.
  if [ "${SKIP_CADDY}" != "1" ] && [ -n "${DOMAIN}" ]; then
    if systemctl is-active --quiet caddy; then
      systemctl reload caddy || systemctl restart caddy
    else
      systemctl restart caddy
    fi
  fi
  if [ "${SKIP_CADDY}" = "1" ] || [ -z "${DOMAIN}" ]; then
    systemctl restart apache2
  fi
}

main() {
 case "${1:-}" in
  --prebuilt)
   [[ $# == 1 ]] || fail "--prebuilt does not accept extra arguments."
   SKIP_BUILD=1
   ;;
  --show-credentials)
   shift
   [ "$#" -eq 0 ] || fail "--show-credentials does not accept extra arguments."
   show_credentials
   return
   ;;
  -h|--help)
   print_usage
   return
   ;;
  "") ;;
  *) fail "Unknown argument: $1. Use --help for usage." ;;
 esac

 validate_install_scope
 need_root
 if [[ -z ${DESTDIR} ]]; then
   require_maintenance_path "${APP_DIR}"
   require_maintenance_path "${ENV_FILE}"
   require_maintenance_path "${RUNTIME_ENV_FILE}"
   require_maintenance_path "${SCRIPT_DIR}/install.sh"
   require_release_source "${SOURCE_DIR}"
   require_release_source "${APP_DIR}"
 fi
 validate_source_target
 source "${SCRIPT_DIR}/package.sh"
 local render_only=0
 if [[ -f ${SOURCE_DIR}/prebuilt-manifest.json ]]; then SKIP_BUILD=1; fi
 if [[ ${SKIP_BUILD} == 1 ]]; then
   if [[ -n ${DESTDIR} && ${SKIP_DB_SETUP} == 1 && $# == 0 && ! -e ${SOURCE_DIR}/prebuilt-manifest.json ]]; then
     render_only=1
   else
     [[ -z ${REPO_URL} ]] || fail "Prebuilt installation requires a local SOURCE_DIR without REPO_URL"
     SOURCE_DIR="$(realpath -- "${SOURCE_DIR}")"
   fi
 fi
 if (( !render_only )); then begin_deployment "${SERVICE_PREFIX}"; fi
 init_instance_state
 install_packages
 if [[ ${SKIP_BUILD} == 1 && ${render_only} == 0 ]]; then
   verify_prebuilt "${SOURCE_DIR}" "$(resolve_node_tool node)"
 fi
 install_docker
 prepare_app_user
 add_app_user_to_docker_group
 prepare_quick_service_storage
  install_source=${APP_DIR}
  if (( !render_only )) && [[ ! ${SOURCE_DIR} -ef ${APP_DIR} && ( -e ${APP_DIR}/.git || -f ${APP_DIR}/package.json ) ]]; then
    prepare_install_candidate
    install_source=${candidate}
  fi
  sync_source "${install_source}"
  if (( !render_only )); then save_install_settings; fi
  write_env_if_missing
  sync_installer_env_overrides
  auto_generate_env_secrets
  setup_postgres
  validate_env
  if [[ -x ${install_source}/deploy/preflight.sh ]]; then
    APP_DIR="${APP_DIR}" ENV_FILE="${ENV_FILE}" NEXT_HOST="${NEXT_HOST}" NEXT_PORT="${NEXT_PORT}" SSH_WS_PORT="${SSH_WS_PORT}" "${install_source}/deploy/preflight.sh"
  fi
  create_runtime_dirs
  if (( !render_only )); then
    build_app
    runtime_written=1
  fi
  create_runtime_env_file
  install_systemd
  restart_services
  install_proxy
  if (( !render_only )); then
    if [[ -z ${DESTDIR} && ${SKIP_SYSTEMD} != 1 ]]; then enable_installed_units; fi
    cutover=0 restore_settings=0
    rm -rf -- "${old}"
  fi
  log "Done. App directory: ${APP_DIR}"
}

main "$@"
