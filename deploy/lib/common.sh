# Checks the deploy scripts share. A caller that uses the validation defines fail first.

# Demo switches that must never reach a production host.
UNSAFE_PRODUCTION_FLAGS=(
  ENABLE_DEMO_FALLBACK
  AUTH_DEMO_FALLBACK
  SERVER_DEMO_FALLBACK
  STORAGE_DEMO_FALLBACK
  COMMAND_DEMO_FALLBACK
  SEED_DEMO_DATA
)

# What every role needs from the environment file, with a real value.
REQUIRED_SECRET_SETTINGS=(DATABASE_URL AUTH_SESSION_SECRET ADMIN_INITIAL_PASSWORD SSH_WS_SECRET STORAGE_DIRECT_ACCESS_SECRET ENCRYPTION_KEY)

reject_unsafe_production_flags() {
  local flag
  for flag in "${UNSAFE_PRODUCTION_FLAGS[@]}"; do
    [[ ${!flag:-false} != true ]] || fail "${flag}=true is unsafe for production. Use an isolated local setup for demos."
  done
}

# Values the environment templates ship with, and masked values copied from a log.
is_placeholder_value() {
  case "${1:-}" in
    ""|*REPLACE_WITH*|*CHANGE_ME*|*CHANGE_THIS*|*your-domain.example*|*example.com*|*\${encoded_pw}*|*\*\*\**) return 0 ;;
    *) return 1 ;;
  esac
}

# Windows editors save .env files with CRLF line endings, and copy-paste can drag
# leading or trailing whitespace into a value. Both change the secret the app
# derives byte for byte: name the setting without printing its value.
check_secret_encoding() {
  local name=$1 env_file=$2 tab=$'\t'
  local value="${!name:-}"
  [[ -n ${value} ]] || return 0
  [[ ${value} != *$'\r'* ]] || fail "${name} contains a carriage return (CRLF line endings in ${env_file}); re-save the file with LF endings"
  case "${value}" in
    " "*|*" "|"${tab}"*|*"${tab}") fail "${name} has leading or trailing whitespace in ${env_file}" ;;
  esac
}

# The loaded settings can run a production installation: every required one holds a
# real value, the secrets the app derives keys from are encoded as written, the
# session secret is long enough to sign with, and no demo switch is on.
require_production_settings() {
  local env_file=$1 name
  for name in "${REQUIRED_SECRET_SETTINGS[@]}"; do
    [[ -n ${!name:-} ]] || fail "${name} is missing in ${env_file}"
    if is_placeholder_value "${!name}"; then fail "${name} still contains a placeholder in ${env_file}"; fi
  done
  if [[ -n ${ENCRYPTION_KEY_PREVIOUS:-} ]] && is_placeholder_value "${ENCRYPTION_KEY_PREVIOUS}"; then
    fail "ENCRYPTION_KEY_PREVIOUS still contains a placeholder in ${env_file}"
  fi
  for name in SSH_WS_SECRET AUTH_SESSION_SECRET ENCRYPTION_KEY ENCRYPTION_KEY_PREVIOUS; do check_secret_encoding "${name}" "${env_file}"; done
  (( ${#AUTH_SESSION_SECRET} >= 32 )) || fail "AUTH_SESSION_SECRET is shorter than 32 characters. Generate one with: openssl rand -base64 48"
  reject_unsafe_production_flags
}

# A random secret of letters and digits, as long as asked.
random_secret() {
  local length=${1:-48} secret
  secret="$(openssl rand -base64 $(( length * 2 )) | tr -dc 'a-zA-Z0-9' | head -c "${length}")"
  (( ${#secret} == length )) || fail "Could not generate a random secret"
  printf '%s' "${secret}"
}

# The settings an installed role runs with: the runtime file once an installer wrote one.
installed_env_file() {
  if [[ -f $1/.env.runtime ]]; then printf '%s' "$1/.env.runtime"; else printf '%s' "$1/.env.local"; fi
}

# The SSH gateway protocol probe imports the release's dependencies: run as root, it
# drops to the service account. NAME=value arguments join the probe's environment.
run_ssh_gateway_probe() {
  local app_dir=$1 user=$2
  shift 2
  local probe=(env SSH_WS_HOST="${SSH_WS_HOST:-}" SSH_WS_PORT="${SSH_WS_PORT:-}" SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}"
    "$@" node "${app_dir}/scripts/check-ssh-gateway.mjs")
  if [[ ${EUID} == 0 && -n ${user} && ${user} != root ]] && command -v runuser >/dev/null 2>&1; then
    runuser -u "${user}" -- "${probe[@]}"
  else
    "${probe[@]}"
  fi
}
