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

shell_escape_sed_replacement() {
 # Escape &, \, /, #, and | for use in sed replacement strings.
 # Also escape newlines (rare in secrets but breaks sed if present).
 printf '%s' "$1" | sed -e 's/[&\/#|]/\\&/g'
}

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

# Read saved paths using the same data parser used before source synchronization.
env_file_value() {
  listen_setting "${ENV_FILE}" "$1"
}

remove_env_var() {
 local name="$1"
 [ -f "${ENV_FILE}" ] || return 0
 sed -i "/^${name}=/d" "${ENV_FILE}"
}

print_usage() {
 cat <<EOF
Usage: sudo ./install.sh [--show-credentials]

Options:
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

build_systemd_path() {
  local node_path="$1" npm_path="$2" npx_path="$3"
  local path_value="" dir candidate
  for candidate in "${node_path}" "${npm_path}" "${npx_path}"; do
    dir="$(dirname "${candidate}")"
    case ":${path_value}:" in
      *":${dir}:"*) ;;
      *) path_value="${path_value:+${path_value}:}${dir}" ;;
    esac
  done
  for dir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
    case ":${path_value}:" in
      *":${dir}:"*) ;;
      *) path_value="${path_value}:${dir}" ;;
    esac
  done
  printf '%s\n' "${path_value}"
}

# Optional ReadWritePaths entries for the data directories named in the environment file, when they lie outside
# what the unit templates already list. The units run with ProtectSystem=strict: a custom STORAGE_ROOT, BACKUP_DIR,
# ARIA2_RPC_DIR or FILE_VERSION_DIR was created and saved by this installer, and the services could not write there.
# Each entry carries "-": systemd refuses to start a unit whose ReadWritePaths names a path that does not exist.
custom_data_read_write_paths() {
  local data_path listed=""
  for data_path in "$@"; do
    case "${data_path}" in
      /*) ;;
      *) continue ;;
    esac
    data_path="${data_path%/}"
    case "${data_path}" in
      ""|*[[:space:]]*) continue ;;
    esac
    case "${data_path}/" in
      "/var/lib/${APP_SLUG}/"*|"/var/backups/${APP_SLUG}/"*|"${APP_DIR}/storage/"*|"${APP_DIR}/backups/"*|"${APP_DIR}/uploads/"*|"${APP_DIR}/downloads/"*|/tmp/*) continue ;;
    esac
    case " ${listed} " in
      *" -${data_path} "*) continue ;;
    esac
    listed="${listed:+${listed} }-${data_path}"
  done
  printf '%s' "${listed}"
}

is_placeholder_value() {
  local value="${1:-}"
  case "${value}" in
    ""|*REPLACE_WITH*|*CHANGE_ME*|*CHANGE_THIS*|*your-domain.example*|*example.com*|*\${encoded_pw}*|*\*\*\**)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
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
  for pkg_cmd in "update-ca-certificates:ca-certificates" "curl:curl" "gpg:gnupg" "git:git" "ssh:openssh-client" "sshpass:sshpass" "rsync:rsync" "ss:iproute2" "ip:iproute2" "aria2c:aria2" "make:build-essential" "gcc:build-essential" "python3:python3" "openssl:openssl" "sudo:sudo"; do
    local cmd="${pkg_cmd%%:*}"
    local pkg="${pkg_cmd##*:}"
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
  local node_major=0 node_minor=0 node_patch=0 node_version="" node_path="" node_candidate="" node_real=""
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
    node_minor="${node_version#*.}"; node_minor="${node_minor%%.*}"
    node_patch="${node_version##*.}"
    # The installer can run standalone before the project (and its preflight) has been downloaded.
    if [ "${node_major}" -ge "${NODE_VERSION_MAJOR}" ] && {
      { [ "${node_major}" -eq 22 ] && { [ "${node_minor}" -gt 22 ] || { [ "${node_minor}" -eq 22 ] && [ "${node_patch}" -ge 2 ]; }; }; } ||
      { [ "${node_major}" -eq 24 ] && [ "${node_minor}" -ge 15 ]; } || [ "${node_major}" -ge 26 ];
    }; then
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

  # ── Phase 3: Caddy ───────────────────────────────────────────────
  if [ "${SKIP_CADDY}" = "1" ]; then
    log " ○ Caddy: skipped (SKIP_CADDY=1); Apache reverse proxy will be used"
  elif [ -z "${DOMAIN}" ]; then
    log " ○ Caddy: skipped (DOMAIN is empty); Apache IP/direct reverse proxy will be used"
  elif have_cmd caddy; then
    log " ✓ Caddy already installed: $(caddy version 2>/dev/null || echo 'present')"
  else
    # Caddy needs ports 80/443. Another server on port 80 may be serving other
    # sites: stopping and disabling it silently was a surprise (A10-05). Fail
    # with the owner's name unless TAKE_OVER_PORT_80=1 says to take it over.
    if ss -tlnp 2>/dev/null | grep -q ':80\b'; then
      local port80_owner
      port80_owner="$(ss -tlnp 2>/dev/null | grep ':80\b' | head -1 | grep -oP 'users=\(\("\K[^"]+' || true)"
      if [ -n "${port80_owner}" ]; then
        if [ "${TAKE_OVER_PORT_80:-0}" = "1" ]; then
          log "Stopping ${port80_owner} on port 80 to make room for Caddy (TAKE_OVER_PORT_80=1)"
          systemctl stop "${port80_owner}" 2>/dev/null || true
          systemctl disable "${port80_owner}" 2>/dev/null || true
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
    apt-get install -y caddy
    log " ✓ Caddy installed: $(caddy version 2>/dev/null || echo 'done')"
  fi

  # ── Phase 4: PostgreSQL ───────────────────────────────────────────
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
  validate_source_target
  local source_real app_real cloned=0
  source_real="$(realpath -m -- "${SOURCE_DIR}")"
  app_real="$(realpath -m -- "${APP_DIR}")"
  if [ -d "${APP_DIR}" ] && [ "${source_real}" = "${app_real}" ]; then
    warn "SOURCE_DIR and APP_DIR are the same (${APP_DIR}); skipping source sync"
  elif [ -n "${REPO_URL}" ]; then
    if [ -e "${APP_DIR}/.git" ]; then
      # A previous build may have regenerated the route catalog in place.
      git -C "${APP_DIR}" checkout -q -- docs/route-catalog.json 2>/dev/null || true
      git -C "${APP_DIR}" pull --ff-only origin
    else
      git clone -- "${REPO_URL}" "${APP_DIR}"
      cloned=1
    fi
  else
    local setting value top configured_file path
    local -a protected=("${ENV_FILE:-${APP_DIR}/.env.local}" "${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}") rsync_protect=() tar_protect=()
    for setting in STORAGE_ROOT DOWNLOAD_ROOT BACKUP_DIR ARIA2_RPC_DIR FILE_VERSION_DIR MEDIA_UPLOAD_TMP_DIR MEDIA_THUMB_CACHE_DIR IMAGE_UPLOAD_DIR VCH_STORAGE_ROOT; do
      for configured_file in "" "${ENV_FILE:-${APP_DIR}/.env.local}" "${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}" \
          "${APP_DIR}/.env.production.local" "${APP_DIR}/.env.production" "${APP_DIR}/.env"; do
        value="${!setting:-}"
        if [[ -n ${configured_file} ]]; then
          [[ -f ${configured_file} ]] || continue
          value="$(listen_setting "${configured_file}" "${setting}")"
        fi
        [[ -n ${value} ]] || continue
        if [[ ${setting} == VCH_STORAGE_ROOT ]]; then value="${value%/}/storage/vps-backups"; fi
        protected+=("${value}")
      done
    done
    for value in "${protected[@]}"; do
      case "${value}" in
        *'$'*|*'`'*|*'\'*|'~'*) fail "Cannot resolve persistent path before copying release files" ;;
      esac
      [[ ${value} == /* ]] || value="${app_real}/${value}"
      # Preserve both the configured path and a possible symlink destination.
      for path in "$(realpath -ms -- "${value}")" "$(realpath -m -- "${value}")"; do
        [[ ${path} != / && ${path} != "${app_real}" && ${app_real} != "${path}/"* ]] ||
          fail "Persistent path overlaps the release root"
        [[ ${path} == "${app_real}/"* ]] || continue
        top="${path#"${app_real}/"}"; top="${top%%/*}"
        if is_shared_env_path "${top}"; then continue; fi
        case "${top}" in storage|tmp|uploads|downloads|backups|logs) continue ;; esac
        [[ ${top} != *[\*\?\[\]\\]* && ! -e ${source_real}/${top} && ! -L ${source_real}/${top} ]] ||
          fail "Persistent path overlaps release source: ${top}"
        [[ ! -L ${app_real}/${top} ]] || fail "Symlinked persistent path requires review: ${top}"
        rsync_protect+=("--exclude=/${top}")
        tar_protect+=("--exclude=./${top}")
      done
    done
    if have_cmd rsync; then
      # Anchored filters retain runtime data while installing nested source
      # directories such as src/lib/downloads that have the same name.
      rsync -a --delete "${rsync_protect[@]}" --include="/${release_env_template}" --exclude="/${local_env_glob}" \
        --exclude /.git --exclude '/node_modules*' --exclude '/.next*' --exclude '/dist*' --exclude /backups --exclude /storage --exclude /tmp --exclude /uploads --exclude /downloads --exclude /logs \
        --exclude /.cache --exclude /.npm --exclude /coverage --exclude /.playwright-output --exclude /.dast-output --exclude /tsconfig.tsbuildinfo \
        "${SOURCE_DIR}/" "${APP_DIR}/"
    else
      warn "rsync not found; falling back to tar-based source sync"
      local env_excludes=()
      tar_env_excludes "${SOURCE_DIR}" env_excludes
      (cd "${SOURCE_DIR}" && tar \
        --exclude ./.git --exclude './node_modules*' --exclude './.next*' --exclude './dist*' --exclude ./backups --exclude ./storage --exclude ./tmp --exclude ./uploads --exclude ./downloads --exclude ./logs \
        --exclude ./.cache --exclude ./.npm --exclude ./coverage --exclude ./.playwright-output --exclude ./.dast-output --exclude ./tsconfig.tsbuildinfo "${env_excludes[@]}" "${tar_protect[@]}" \
        -cf - .) | (cd "${APP_DIR}" && tar -xf -)
    fi
  fi
  local data_dir
  for data_dir in storage tmp uploads downloads backups logs; do
    [[ ! -L ${app_real}/${data_dir} ]] || fail "Unexpected data directory symlink: ${data_dir}"
    if [[ ${cloned} == 1 && -d ${app_real}/${data_dir} ]]; then
      # git clone populated tracked placeholders in a previously empty destination.
      record_created_data_dir "${app_real}/${data_dir}" tree
    else
      create_data_dir "${app_real}/${data_dir}"
    fi
    if [[ -z ${DESTDIR:-} ]]; then chown "${APP_USER}:${APP_USER}" "${app_real}/${data_dir}"; fi
  done
}

write_env_if_missing() {
  if [ ! -f "${ENV_FILE}" ]; then
    [ -f "${ENV_TEMPLATE}" ] || ENV_TEMPLATE="${APP_DIR}/.env.example"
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
    [ "${!flag:-false}" != "true" ] || fail "${flag}=true is not allowed for this production installer. Use an isolated local setup for demos."
  done
}

validate_env() {
 [ -f "${ENV_FILE}" ] || fail "Missing ${ENV_FILE}. Create it from deploy/env.production.example first."
 # Re-source .env.local to pick up any values written by auto_generate_env_secrets.
 # shellcheck disable=SC1090
 load_install_settings "${ENV_FILE}"
 local required
 for required in DATABASE_URL AUTH_SESSION_SECRET ADMIN_INITIAL_PASSWORD SSH_WS_SECRET STORAGE_DIRECT_ACCESS_SECRET ENCRYPTION_KEY; do
 [ -n "${!required:-}" ] || fail "${required} is required in ${ENV_FILE}."
 if is_placeholder_value "${!required:-}"; then
 fail "${required} still contains a placeholder in ${ENV_FILE}."
 fi
 done
 if [ "${#AUTH_SESSION_SECRET}" -lt 32 ]; then
 fail "AUTH_SESSION_SECRET must be at least 32 characters. Generate one with: openssl rand -base64 48"
 fi
 if [ -n "${SSH_WS_ALLOWED_ORIGINS:-}" ] && is_placeholder_value "${SSH_WS_ALLOWED_ORIGINS}"; then
 fail "SSH_WS_ALLOWED_ORIGINS still contains a placeholder in ${ENV_FILE}."
 fi
 if [ -n "${NEXT_PUBLIC_APP_PUBLIC_LABEL:-}" ] && is_placeholder_value "${NEXT_PUBLIC_APP_PUBLIC_LABEL}"; then
 fail "NEXT_PUBLIC_APP_PUBLIC_LABEL still contains a placeholder in ${ENV_FILE}."
 fi
  reject_unsafe_production_flags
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

  # The SSH_WS_ALLOWED_ORIGINS auto-set logic lives in generate_or_validate_env()
# (lines 419-444) — it covers both domain and IP-only modes with localhost fallbacks.
# This block below is removed to avoid double-execution with wrong :NEXT_PORT suffix.
#
# ── SSH_WS_ALLOWED_ORIGINS ───────────────────────────────────────
# (consolidated into generate_or_validate_env below)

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

 # ── SSH_WS_SECRET ────────────────────────────────────────────────
 if is_placeholder_value "${SSH_WS_SECRET:-}" || [ -z "${SSH_WS_SECRET:-}" ]; then
 local ws_secret
 ws_secret="$(openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 48)"
 set_env_var SSH_WS_SECRET "${ws_secret}"
 SSH_WS_SECRET="${ws_secret}"
 log "Auto-generated SSH_WS_SECRET"
 changed=1
 fi

 # ── STORAGE_DIRECT_ACCESS_SECRET ────────────────────────────────
 if is_placeholder_value "${STORAGE_DIRECT_ACCESS_SECRET:-}" || [ -z "${STORAGE_DIRECT_ACCESS_SECRET:-}" ]; then
 local storage_secret
 storage_secret="$(openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 48)"
 set_env_var STORAGE_DIRECT_ACCESS_SECRET "${storage_secret}"
 STORAGE_DIRECT_ACCESS_SECRET="${storage_secret}"
 log "Auto-generated STORAGE_DIRECT_ACCESS_SECRET"
 changed=1
 fi

 # ── ARIA2_RPC_SECRET ─────────────────────────────────────────────
 if is_placeholder_value "${ARIA2_RPC_SECRET:-}" || [ -z "${ARIA2_RPC_SECRET:-}" ]; then
 local aria2_secret
 aria2_secret="$(openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 48)"
 set_env_var ARIA2_RPC_SECRET "${aria2_secret}"
 ARIA2_RPC_SECRET="${aria2_secret}"
 log "Auto-generated ARIA2_RPC_SECRET"
 changed=1
 fi

 # ── Public browser env guard ─────────────────────────────────────
 # SSH_WS_SECRET is a server-only signing key. Never mirror it into a
 # NEXT_PUBLIC_* variable because those values are bundled into browser code.
 if [ -n "${NEXT_PUBLIC_SSH_WS_SECRET:-}" ]; then
 warn "Removing deprecated NEXT_PUBLIC_SSH_WS_SECRET from ${ENV_FILE}; browser-exposed SSH secrets are not allowed"
 remove_env_var NEXT_PUBLIC_SSH_WS_SECRET
 unset NEXT_PUBLIC_SSH_WS_SECRET
 changed=1
 fi

 # ── ENCRYPTION_KEY (for SSH private key encryption at rest) ──────
 if is_placeholder_value "${ENCRYPTION_KEY:-}" || [ -z "${ENCRYPTION_KEY:-}" ]; then
 local enc_key
 enc_key="$(openssl rand -base64 48 | tr -dc 'a-zA-Z0-9' | head -c 48)"
 set_env_var ENCRYPTION_KEY "${enc_key}"
 ENCRYPTION_KEY="${enc_key}"
 log "Auto-generated ENCRYPTION_KEY"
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

with_install_env() (
  set -a
  load_install_settings "${ENV_FILE}"
  set +a
  "$@"
)

build_app() {
 log "Installing dependencies and building application"
 cd "${APP_DIR}"
 # Native dependencies must be present before npm ci / node-gyp. On portable
 # preinstalled hosts do not silently try apt after SKIP_PACKAGES=1.
 if ! have_cmd make || ! have_cmd gcc || ! have_cmd python3; then
   if [ "${SKIP_PACKAGES}" = "1" ]; then
     fail "Build requires make, gcc and python3. Install them with your distribution package manager before using SKIP_PACKAGES=1."
   fi
   log "Installing build-essential and python3 for native modules"
   apt-get install -y build-essential python3
 fi
  load_install_settings "${ENV_FILE}"
  export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4096}"
  export NEXT_TELEMETRY_DISABLED="${NEXT_TELEMETRY_DISABLED:-1}"
  # package.json "build" runs scripts/guard-live-next-build.mjs first. On a fresh
  # host the service unit does not exist yet; without an authorize flag the
  # guard treats systemctl non-zero as "refuse uncoordinated build" and the
  # whole one-click installer dies mid-way. For upgrades the same guard refuses
  # while the unit is still active, so stop it first (restart_services brings
  # it back later). DESTDIR dry-runs never touch host units.
  export VCONTROLHUB_DEPLOY_BUILD=1
  export VCONTROLHUB_ALLOW_BUILD=1
  if [ "${SKIP_BUILD}" = "1" ]; then
    log "Skipping npm install and build (SKIP_BUILD=1)"
    return
  fi
  if [ -z "${DESTDIR}" ] && [ "${SKIP_SYSTEMD}" != "1" ] && have_cmd systemctl; then
    local next_unit="${SERVICE_PREFIX}-next.service"
    local worker_unit="${SERVICE_PREFIX}-worker.service"
    if systemctl list-unit-files "${next_unit}" >/dev/null 2>&1 \
      && systemctl is-active --quiet "${next_unit}" 2>/dev/null; then
      log "Stopping ${next_unit} before production build (avoids overwriting a live .next)"
      systemctl stop "${next_unit}" || warn "Could not stop ${next_unit}; build may still be refused by guard-live-next-build"
    fi
    if systemctl list-unit-files "${worker_unit}" >/dev/null 2>&1 \
      && systemctl is-active --quiet "${worker_unit}" 2>/dev/null; then
      log "Stopping ${worker_unit} before production build"
      systemctl stop "${worker_unit}" || warn "Could not stop ${worker_unit}"
    fi
  fi
  local stage_dir
  stage_dir="$(mktemp -d /var/tmp/vch-build.XXXXXXXX)"
  (
    trap 'rm -rf -- "${stage_dir}"' EXIT
    copy_build_inputs "${APP_DIR}" "${stage_dir}"
    cd "${stage_dir}"
    unset DATABASE_URL PG_DB_PASSWORD AUTH_SESSION_SECRET ADMIN_INITIAL_PASSWORD SSH_WS_SECRET STORAGE_DIRECT_ACCESS_SECRET ARIA2_RPC_SECRET ENCRYPTION_KEY
    as_release_builder npm ci --include=dev
    DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" as_release_builder npm run prisma:generate
    if [[ ${SKIP_DB_SETUP} != 1 ]]; then
      with_install_env as_release_builder node deploy/check-upgrade-migrations.mjs
      with_install_env as_release_builder npm run prisma:deploy
      with_install_env as_release_builder npm exec --no -- tsx deploy/prepare-cost-ledger.ts
      if [[ ${SKIP_SEED} != 1 ]]; then
        log "Seeding database (admin user, roles, permissions)"
        with_install_env as_release_builder npm run db:seed
      fi
    fi
    with_public_build_env "${APP_DIR}" "${ENV_FILE}" as_release_builder npm run build
    as_release_builder npm run build:runtime
    copy_build_artifacts "${stage_dir}" "${APP_DIR}"
  )
  # The build cache is useful only between builds. Removing it after a successful
  # production deploy keeps small VPS disks from filling up while preserving all
  # runtime files (.next/server, .next/static, dist, node_modules).
  rm -rf .next/cache
  install -d -m 750 -o "${APP_USER}" -g "${APP_USER}" .next/cache
  # Keep the exact dependency tree used to generate Prisma Client and build
  # Next.js. A second production-only install removes Prisma's generated client;
  # pruning can also leave the runtime on versions different from the build.
  # Deployment packaging may trim this tree only after producing a standalone
  # artifact that contains all generated and runtime dependencies.
 # Verify compiled runtime entrypoints are available before systemd restart.
 if [ ! -f dist/server.js ] || [ ! -f dist/worker.js ] || [ ! -f dist/ssh-ws-proxy.js ]; then
   fail "Runtime bundle missing after build. Expected dist/server.js, dist/worker.js and dist/ssh-ws-proxy.js."
 fi

  # The SSH gateway runs as a separate DynamicUser. Keep credentials private,
  # but make bundled runtime code traversable even when invoked with umask 077.
  chmod o+x "${APP_DIR}"
  chmod -R o+rX "${APP_DIR}/dist" "${APP_DIR}/node_modules" "${APP_DIR}/scripts"
  chmod o+r "${APP_DIR}/package.json"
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
# DATABASE_URL is not kept: the migrations and the seed run against the one in the env file, so a runtime copy
# that outlived an edit sent the service to the old database while the new one was migrated and seeded.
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

install_systemd() {
  if [ "${SKIP_SYSTEMD}" = "1" ]; then
    warn "Skipping systemd unit installation"
    return
  fi
  log "Installing systemd units"
  if [ -n "${DESTDIR}" ]; then
    case "${DESTDIR}" in
      /tmp/*|/var/tmp/*) ;;
      *) fail "Refusing to install systemd units with DESTDIR=${DESTDIR}. DESTDIR is only for isolated installer tests under /tmp or /var/tmp." ;;
    esac
    [ "${SKIP_RESTART}" = "1" ] || fail "Refusing to install with DESTDIR=${DESTDIR} unless SKIP_RESTART=1. DESTDIR is for isolated installer tests only."
    [ "${INSTALL_SYSTEMD_UNITS:-0}" = "1" ] || fail "Refusing to write systemd units with DESTDIR=${DESTDIR} unless INSTALL_SYSTEMD_UNITS=1. Use isolated unit-render tests only; never export DESTDIR into a live deployment shell."
  else
    case "${APP_DIR}" in
      /tmp/*|/var/tmp/*) fail "Refusing to install live systemd units from temporary APP_DIR=${APP_DIR}. Use DESTDIR for isolated installer tests." ;;
    esac
  fi
  local node_bin npm_bin npx_bin systemd_path
  local quick_service_read_write_paths=""
  node_bin="$(resolve_node_tool node)"
  npm_bin="$(resolve_node_tool npm)"
  npx_bin="$(resolve_node_tool npx)"
  systemd_path="$(build_systemd_path "${node_bin}" "${npm_bin}" "${npx_bin}")"
  if [ "${SKIP_DOCKER}" != "1" ]; then
    # Optional ("-"): the installer makes some fifty directories under /opt for services that may never be
    # installed; one removed by hand must not keep the application from starting.
    quick_service_read_write_paths=" $(quick_service_host_paths | sed 's|^|-|' | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  fi
  local custom_data_paths aria2_data_paths
  # The last two are the application's to place (beside the file history by default); named in the
  # environment file, they must be writable for the web process and the worker, which share them.
  local image_upload_dir vch_storage_root vps_backup_dir=""
  image_upload_dir="$(env_file_value IMAGE_UPLOAD_DIR)"
  vch_storage_root="$(env_file_value VCH_STORAGE_ROOT)"
  if [ -n "${vch_storage_root}" ]; then
    vps_backup_dir="${vch_storage_root%/}/storage/vps-backups"
  fi
  for extra_dir in "${image_upload_dir}" "${vps_backup_dir}"; do
    if [ -n "${extra_dir}" ] && [[ "${extra_dir}" = /* ]] && [ -z "${DESTDIR}" ]; then
      install -d -m 0750 -o "${APP_USER}" -g "${APP_USER}" "${extra_dir}"
    fi
  done
  custom_data_paths="$(custom_data_read_write_paths "${STORAGE_ROOT:-}" "${BACKUP_DIR:-}" "${ARIA2_RPC_DIR:-}" "${FILE_VERSION_DIR:-}" "$(env_file_value MEDIA_UPLOAD_TMP_DIR)" "$(env_file_value MEDIA_THUMB_CACHE_DIR)" "${image_upload_dir}" "${vps_backup_dir}")"
  [ -z "${custom_data_paths}" ] || quick_service_read_write_paths="${quick_service_read_write_paths} ${custom_data_paths}"
  aria2_data_paths="$(custom_data_read_write_paths "${ARIA2_RPC_DIR:-}")"
  [ -z "${aria2_data_paths}" ] || aria2_data_paths=" ${aria2_data_paths}"
  local escaped_site_name escaped_read_write_paths escaped_aria2_data_paths
  # A site name may hold "&" or "|" ("R&D"): raw in a sed replacement, the first printed the placeholder back and
  # the second stopped the installer after the build.
  escaped_site_name="$(shell_escape_sed_replacement "${SITE_NAME}")"
  escaped_read_write_paths="$(shell_escape_sed_replacement "${quick_service_read_write_paths}")"
  escaped_aria2_data_paths="$(shell_escape_sed_replacement "${aria2_data_paths}")"
  local svc
  for svc in next worker ssh-ws aria2; do
    local src="${APP_DIR}/deploy/systemd/${APP_SLUG}-${svc}.service.example"
    # Custom APP_SLUG installs have no slug-named templates in the repo;
    # fall back to the canonical shipped templates.
    [ -f "${src}" ] || src="${APP_DIR}/deploy/systemd/vcontrolhub-${svc}.service.example"
    if [ "${svc}" = "aria2" ] && [ ! -f "${src}" ]; then
      warn "aria2 systemd template not found; the application will spawn aria2 itself (unconfined)"
      continue
    fi
    [ -f "${src}" ] || fail "Systemd template not found: ${src}"
    if [ -n "${DESTDIR}" ]; then
      case "${src}" in
        /tmp/*|/var/tmp/*) ;;
        *) fail "Refusing to use production systemd template source ${src} while DESTDIR=${DESTDIR}. Test templates must live inside the isolated temp app dir." ;;
      esac
    fi
    if awk '
      /^\[/ { section=$0 }
      section == "[Unit]" && /^[[:space:]]*(WorkingDirectory|EnvironmentFile|User|Group)=/ { bad=1 }
      END { exit bad ? 0 : 1 }
    ' "${src}"; then
      fail "Invalid systemd template ${src}: service-only keys must be under [Service], not [Unit]. Refusing to install a broken unit."
    fi
    if ! grep -Eq '^\[Service\]' "${src}" || ! grep -Eq '^ExecStart=' "${src}"; then
      fail "Invalid systemd template ${src}: missing [Service] or ExecStart."
    fi
    local dst="${DESTDIR}/etc/systemd/system/${SERVICE_PREFIX}-${svc}.service"
    mkdir -p "$(dirname "${dst}")"
    # Remove immutable flag if present (from hardening or previous deployment)
    chattr -i "${dst}" 2>/dev/null || true
sed \
      -e "s|{{SITE_NAME}}|${escaped_site_name}|g" \
      -e "s|{{APP_DIR}}|${APP_DIR}|g" \
      -e "s|{{ENV_FILE}}|${ENV_FILE}|g" \
      -e "s|{{RUNTIME_ENV_FILE}}|${RUNTIME_ENV_FILE}|g" \
      -e "s|{{SYSTEMD_PATH}}|${systemd_path}|g" \
      -e "s|{{NODE_BIN}}|${node_bin}|g" \
      -e "s|{{NPM_BIN}}|${npm_bin}|g" \
      -e "s|{{NPX_BIN}}|${npx_bin}|g" \
      -e "s|{{NEXT_PORT}}|${NEXT_PORT}|g" \
      -e "s|{{SSH_WS_PORT}}|${SSH_WS_PORT}|g" \
      -e "s|{{APP_USER}}|${APP_USER}|g" \
      -e "s|{{APP_SLUG}}|${APP_SLUG}|g" \
      -e "s|{{QUICK_SERVICE_READ_WRITE_PATHS}}|${escaped_read_write_paths}|g" \
      -e "s|{{ARIA2_DATA_READ_WRITE_PATHS}}|${escaped_aria2_data_paths}|g" \
      -e "s|{{SERVICE_PREFIX}}|${SERVICE_PREFIX}|g" \
      -e "s|{{BACKUP_DIR}}|${BACKUP_DIR:-/var/backups/${APP_SLUG}}|g" \
      "${src}" > "${dst}"
    chmod 0644 "${dst}"
    systemd-analyze verify "${dst}" >/dev/null 2>&1 || warn "systemd-analyze verify reported warnings for ${dst}"
  done
  # Nightly recovery backup (A10-02): the service and timer templates shipped
  # for a year without anything rendering them.
  local backup_kind
  for backup_kind in service timer; do
    local backup_src="${APP_DIR}/deploy/systemd/${APP_SLUG}-backup.${backup_kind}.example"
    [ -f "${backup_src}" ] || backup_src="${APP_DIR}/deploy/systemd/vcontrolhub-backup.${backup_kind}.example"
    [ -f "${backup_src}" ] || { warn "backup ${backup_kind} template not found; nightly backups stay unscheduled"; continue; }
    local backup_dst="${DESTDIR}/etc/systemd/system/${SERVICE_PREFIX}-backup.${backup_kind}"
    chattr -i "${backup_dst}" 2>/dev/null || true
    sed \
      -e "s|{{SITE_NAME}}|${escaped_site_name}|g" \
      -e "s|{{APP_DIR}}|${APP_DIR}|g" \
      -e "s|{{ENV_FILE}}|${ENV_FILE}|g" \
      -e "s|{{RUNTIME_ENV_FILE}}|${RUNTIME_ENV_FILE}|g" \
      -e "s|{{NODE_BIN}}|${node_bin}|g" \
      -e "s|{{APP_USER}}|${APP_USER}|g" \
      -e "s|{{APP_SLUG}}|${APP_SLUG}|g" \
      -e "s|{{SERVICE_PREFIX}}|${SERVICE_PREFIX}|g" \
      -e "s|{{BACKUP_DIR}}|${BACKUP_DIR:-/var/backups/${APP_SLUG}}|g" \
      "${backup_src}" > "${backup_dst}"
    chmod 0644 "${backup_dst}"
  done
  if [ -z "${DESTDIR}" ]; then
    mkdir -p "${BACKUP_DIR:-/var/backups/${APP_SLUG}}"
    chown "${APP_USER}:${APP_USER}" "${BACKUP_DIR:-/var/backups/${APP_SLUG}}"
    chmod 750 "${BACKUP_DIR:-/var/backups/${APP_SLUG}}"
  fi
  # Older deployments used a drop-in to disable the in-process worker. The
  # setting now lives in the canonical next unit, so remove only that exact
  # legacy file and leave operator-owned drop-ins untouched.
  if [ -z "${DESTDIR}" ]; then
    local legacy_worker_dropin="/etc/systemd/system/${SERVICE_PREFIX}-next.service.d/10-workers.conf"
    if [ -f "${legacy_worker_dropin}" ] \
      && grep -Fxq '[Service]' "${legacy_worker_dropin}" \
      && grep -Fxq 'Environment=VCONTROLHUB_WORKERS_DISABLED=true' "${legacy_worker_dropin}" \
      && [ "$(grep -Evc '^[[:space:]]*(#|$|\[Service\]|Environment=VCONTROLHUB_WORKERS_DISABLED=true)[[:space:]]*$' "${legacy_worker_dropin}")" -eq 0 ]; then
      unlink "${legacy_worker_dropin}"
      rmdir "$(dirname "${legacy_worker_dropin}")" 2>/dev/null || true
      log "Removed obsolete worker drop-in ${legacy_worker_dropin}"
    fi
  fi
  if [ -n "${DESTDIR}" ]; then
    log "Rendered systemd units under ${DESTDIR}; skipping host systemctl daemon-reload/enable"
  else
    systemctl daemon-reload
    local enable_units=("${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service")
    [ ! -f "/etc/systemd/system/${SERVICE_PREFIX}-aria2.service" ] || enable_units+=("${SERVICE_PREFIX}-aria2.service")
    systemctl enable "${enable_units[@]}"
    # The nightly backup timer rendered above (A10-02).
    [ ! -f "/etc/systemd/system/${SERVICE_PREFIX}-backup.timer" ] || systemctl enable --now "${SERVICE_PREFIX}-backup.timer" || warn "could not enable ${SERVICE_PREFIX}-backup.timer"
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
 # Every install/upgrade re-renders the whole file. Keep the previous one (the
 # last five, same naming as deploy.sh) so hand-made changes can be restored.
 if [ -f "${DESTDIR}/etc/caddy/Caddyfile" ]; then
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
 # stopped (and disabled) when TAKE_OVER_PORT_80=1 (A10-05); otherwise the
 # installer says what is in the way and stops.
 local other_web
 for other_web in apache2 nginx; do
 if systemctl is-active --quiet "${other_web}" 2>/dev/null; then
 if [ "${TAKE_OVER_PORT_80:-0}" = "1" ]; then
 log "Stopping ${other_web} (Caddy will handle ports 80/443; TAKE_OVER_PORT_80=1)"
 systemctl stop "${other_web}"
 systemctl disable "${other_web}"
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
  a2enmod proxy proxy_http proxy_wstunnel rewrite headers 2>/dev/null || true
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
  a2dissite 000-default 2>/dev/null || true
  a2ensite next-proxy 2>/dev/null || true
  apache2ctl configtest 2>/dev/null || warn "Apache config test had warnings"
  systemctl enable apache2
 fi
 log "Apache reverse proxy configured for ${server_name} → ${NEXT_HOST}:${NEXT_PORT} + SSH-WS ${SSH_WS_HOST}:${SSH_WS_PORT}"
}

restart_services() {
 [ "${SKIP_RESTART}" = "1" ] && { warn "Skipping service restart"; return; }
 log "Restarting services"
 systemctl restart "${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service"
 if [ -f "/etc/systemd/system/${SERVICE_PREFIX}-aria2.service" ]; then
  systemctl restart "${SERVICE_PREFIX}-aria2.service" || warn "${SERVICE_PREFIX}-aria2.service did not start; magnet/BT relay downloads stay unavailable until it runs (journalctl -u ${SERVICE_PREFIX}-aria2.service)"
 fi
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
    systemctl restart apache2 || warn "Apache reverse proxy did not restart cleanly; check: systemctl status apache2"
  fi
  # Wait for Next.js to be ready (standalone server can take a few seconds)
 local retries=15
 while [ "${retries}" -gt 0 ]; do
 if curl -fsS "$(web_health_url "${APP_DIR}" "${RUNTIME_ENV_FILE}")" >/dev/null 2>&1; then
 log " ✓ Next.js is responding on port ${NEXT_PORT}"
 break
 fi
 retries=$((retries - 1))
 sleep 2
 done
 if [ "${retries}" -eq 0 ]; then
 warn "Next.js did not respond on port ${NEXT_PORT} within 30s; check logs:"
 journalctl --no-pager --lines=30 -u "${SERVICE_PREFIX}-next.service" || true
 fail "Installation failed: Next.js service started but /login never became ready."
 fi
 # An active unit or listening TCP port cannot prove that browser SSH works.
 # Run the dependency-importing probe as APP_USER rather than root.
 if [ "${EUID}" -eq 0 ] && [ -n "${APP_USER:-}" ] && [ "${APP_USER}" != "root" ] && command -v runuser >/dev/null 2>&1; then
   runuser -u "${APP_USER}" -- env SSH_WS_HOST="${SSH_WS_HOST}" SSH_WS_PORT="${SSH_WS_PORT}" SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}" \
     node "${APP_DIR}/scripts/check-ssh-gateway.mjs" || fail "Installation failed: SSH gateway protocol check failed."
 else
   SSH_WS_HOST="${SSH_WS_HOST}" SSH_WS_PORT="${SSH_WS_PORT}" SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}" \
     node "${APP_DIR}/scripts/check-ssh-gateway.mjs" || fail "Installation failed: SSH gateway protocol check failed."
 fi
 systemctl --no-pager --lines=20 status "${SERVICE_PREFIX}-next.service" "${SERVICE_PREFIX}-worker.service" "${SERVICE_PREFIX}-ssh-ws.service" || true
}

main() {
 case "${1:-}" in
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
 init_instance_state
 install_packages
 install_docker
 prepare_app_user
 add_app_user_to_docker_group
 prepare_quick_service_storage
 sync_source
 write_env_if_missing
 sync_installer_env_overrides
 auto_generate_env_secrets
 setup_postgres
 validate_env
 if [ -x "${APP_DIR}/deploy/preflight.sh" ]; then
 APP_DIR="${APP_DIR}" ENV_FILE="${ENV_FILE}" NEXT_HOST="${NEXT_HOST}" NEXT_PORT="${NEXT_PORT}" SSH_WS_PORT="${SSH_WS_PORT}" "${APP_DIR}/deploy/preflight.sh"
 fi
  create_runtime_dirs
  build_app
  create_runtime_env_file
  install_systemd
 install_caddy
 install_apache
 restart_services
 log "Done. App directory: ${APP_DIR}"
}

main "$@"
