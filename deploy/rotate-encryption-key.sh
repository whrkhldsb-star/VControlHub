#!/usr/bin/env bash
# Run on the installed systemd host. After an interruption, repeat this same command.
set +x
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib/listen-address.sh"
source "${SCRIPT_DIR}/lib/common.sh"
source "${SCRIPT_DIR}/lib/release-paths.sh"

fail() { printf '[rotate] %s\n' "$*" >&2; exit 1; }
busy() { printf '[rotate] %s\n' "$*" >&2; exit 75; }

finish() {
  local status=$?
  [[ -z ${temporary:-} ]] || rm -f -- "${temporary}"
  : > "${lock}"
  if (( status != 0 )) && [[ -f ${state} ]]; then
    printf '[rotate] Keep the installed files and run the same command again to resume.\n' >&2
  fi
  exit "${status}"
}

# The marker contains no keys. It distinguishes an interrupted final restart from a new rotation.
record_phase() {
  temporary="$(mktemp "${state}.XXXXXXXX")"
  printf '%s %s\n' "$1" "${relay}" > "${temporary}"
  mv -fT -- "${temporary}" "${state}"
  temporary=""
}

backup_env() {
  local backup
  backup="$(mktemp "$1.before-rotation.XXXXXXXX")"
  cat -- "$1" > "${backup}"
  printf '[rotate] Keep this private copy with the earlier backups: %s\n' "${backup}"
}

# A byte-for-byte literal in both systemd and dotenv. Never evaluate the file or pass a key in argv.
assignment() {
  if [[ $2 != *"'"* ]]; then
    printf "%s='%s'\n" "$1" "$2"
  elif [[ $2 != *'"'* && $2 != *'\'* ]]; then
    printf '%s="%s"\n' "$1" "$2"
  else
    fail "Cannot safely quote $1 in the installed environment"
  fi
}

replace_keys() {
  local file=$1 previous=$2 line
  temporary="$(mktemp "${file}.rotate.XXXXXXXX")"
  {
    while IFS= read -r line || [[ -n ${line} ]]; do
      [[ ${line} =~ ^[[:space:]]*(export[[:space:]]+)?ENCRYPTION_KEY(_PREVIOUS)?[[:space:]]*= ]] || printf '%s\n' "${line}"
    done < "${file}"
    assignment ENCRYPTION_KEY "${current}"
    if [[ -n ${previous} ]]; then assignment ENCRYPTION_KEY_PREVIOUS "${previous}"; fi
  } > "${temporary}"
  [[ "$(listen_setting "${temporary}" ENCRYPTION_KEY)" == "${current}" &&
     "$(listen_setting "${temporary}" ENCRYPTION_KEY_PREVIOUS)" == "${previous}" ]] || fail "Cannot verify ${file}"
  chown --reference="${file}" -- "${temporary}"
  chmod --reference="${file}" -- "${temporary}"
  mv -fT -- "${temporary}" "${file}"
  temporary=""
}

restart_units() {
  local unit
  # The units allow three starts a minute. A rotation that goes on after an interruption needs more.
  systemctl reset-failed "${units[@]}" 2>/dev/null || true
  systemctl restart "${units[@]}"
  for unit in "${units[@]}"; do
    systemctl is-active --quiet "${unit}" || fail "Service did not start: ${unit}"
  done
}

rotate_database() (
  cd -- "${APP_DIR}" || exit 1
  export DATABASE_URL="${database}" ENCRYPTION_KEY="${current}" ENCRYPTION_KEY_PREVIOUS="${previous}"
  runuser -u "${app_user}" -- node scripts/release-migrate.mjs --rotate-encryption-key |
    awk '{ print; fflush() }
      $0 == "[seal-stored-secrets] 0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS" { verified=1 }
      END { exit !verified }'
)

main() {
  [[ $# == 0 ]] || fail "Usage: deploy/rotate-encryption-key.sh"
  [[ $(id -u) == 0 ]] || fail "Run as root on the systemd host"
  APP_DIR="$(realpath -ms -- "${APP_DIR:-${SCRIPT_DIR}/..}")"
  ENV_FILE="$(realpath -ms -- "${ENV_FILE:-${APP_DIR}/.env.local}")"
  RUNTIME_ENV_FILE="$(realpath -ms -- "${RUNTIME_ENV_FILE:-$(installed_env_file "${APP_DIR}")}")"
  state="${APP_DIR}/.env.key-rotation"
  lock="${DEPLOY_LOCK:-/run/lock/vcontrolhub-deploy.lock}"
  mkdir -p -- "$(dirname "${lock}")"
  if [[ ! -e ${lock} ]]; then (set -C; : > "${lock}") || busy "Cannot create deployment lock"; fi
  require_maintenance_path "${lock}"
  exec 9>>"${lock}"
  flock -n 9 || busy "Another deployment is running"
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  printf '%s\n' "$$" > "${lock}"
  [[ ! -e ${APP_DIR}/.restore.lock ]] || busy "Finish the offline restore first"
  require_release_source "${APP_DIR}"
  require_maintenance_path "${state}"
  [[ -s ${APP_DIR}/dist/seal-stored-secrets.js && -f ${APP_DIR}/scripts/release-migrate.mjs ]] || fail "Missing installed release tools"

  local file unit configured database prefix app_user relay=0 phase="" current="" previous=""
  local files=("${ENV_FILE}")
  if [[ ${RUNTIME_ENV_FILE} != "${ENV_FILE}" ]]; then files+=("${RUNTIME_ENV_FILE}"); fi
  for file in "${files[@]}"; do
    require_maintenance_path "${file}"
    [[ -f ${file} && ! -L ${file} ]] || fail "Missing installed environment: ${file}"
  done
  database="$(listen_setting "${ENV_FILE}" DATABASE_URL)"
  [[ -n ${database} && "$(listen_setting "${RUNTIME_ENV_FILE}" DATABASE_URL)" == "${database}" ]] ||
    fail "Check DATABASE_URL in both installed files"
  prefix="${SERVICE_PREFIX:-$(listen_setting "${ENV_FILE}" SERVICE_PREFIX)}"
  prefix="${prefix:-${APP_SLUG:-vcontrolhub}}"
  [[ ${prefix} =~ ^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$ ]] || fail "Invalid service prefix"
  case "$(systemctl show "${prefix}-backup.service" -p ActiveState --value)" in
    inactive|failed) ;;
    *) busy "Backup service is busy" ;;
  esac
  if [[ -f ${state} ]]; then
    read -r phase relay < "${state}"
    [[ ( ${phase} == dual || ${phase} == restart ) && ${relay} =~ ^[01]$ ]] || fail "Invalid rotation state"
  fi
  if systemctl is-active --quiet "${prefix}-aria2.service"; then relay=1; fi
  local units=("${prefix}-next.service" "${prefix}-worker.service" "${prefix}-ssh-ws.service")
  if (( relay )); then units+=("${prefix}-aria2.service"); fi
  for unit in "${units[@]}"; do
    configured="$(systemctl show "${unit}" -p EnvironmentFiles --value)"
    [[ ${configured} == "${RUNTIME_ENV_FILE} (ignore_errors=no)" || ${configured} == "${RUNTIME_ENV_FILE} (ignore_errors=yes)" ||
       ${configured} == "${RUNTIME_ENV_FILE}" ]] ||
      fail "Check EnvironmentFile for ${unit} before rotating this installation"
  done
  app_user="$(systemctl show "${prefix}-worker.service" -p User --value)"
  [[ -n ${app_user} ]] || fail "Cannot determine the installed service account"

  local ENCRYPTION_KEY ENCRYPTION_KEY_PREVIOUS
  for file in "${files[@]}"; do
    ENCRYPTION_KEY="$(listen_setting "${file}" ENCRYPTION_KEY)"
    ENCRYPTION_KEY_PREVIOUS="$(listen_setting "${file}" ENCRYPTION_KEY_PREVIOUS)"
    check_secret_encoding ENCRYPTION_KEY "${file}"
    check_secret_encoding ENCRYPTION_KEY_PREVIOUS "${file}"
    if is_placeholder_value "${ENCRYPTION_KEY}"; then fail "Check ENCRYPTION_KEY in ${file}"; fi
    if [[ -n ${ENCRYPTION_KEY_PREVIOUS} ]]; then
      if is_placeholder_value "${ENCRYPTION_KEY_PREVIOUS}"; then fail "Check ENCRYPTION_KEY_PREVIOUS in ${file}"; fi
      current="${ENCRYPTION_KEY}"
      previous="${ENCRYPTION_KEY_PREVIOUS}"
    fi
  done
  # Between two atomic renames one file can still have just the old key, or already have just the new one.
  current="${current:-${ENCRYPTION_KEY}}"
  [[ ${current} != "${previous}" ]] || fail "The two keys must differ"
  for file in "${files[@]}"; do
    ENCRYPTION_KEY="$(listen_setting "${file}" ENCRYPTION_KEY)"
    ENCRYPTION_KEY_PREVIOUS="$(listen_setting "${file}" ENCRYPTION_KEY_PREVIOUS)"
    [[ ( ${ENCRYPTION_KEY} == "${current}" && ${ENCRYPTION_KEY_PREVIOUS} == "${previous}" ) ||
       ( -n ${phase} && -z ${ENCRYPTION_KEY_PREVIOUS} && ( ${ENCRYPTION_KEY} == "${previous}" || ${ENCRYPTION_KEY} == "${current}" ) ) ]] ||
      fail "Encryption keys differ between installed files"
  done
  if [[ -z ${phase} ]]; then
    for file in "${files[@]}"; do backup_env "${file}"; done
  fi
  if [[ ${phase} != restart || -n ${previous} ]]; then
    record_phase dual
    if [[ -z ${previous} ]]; then
      previous="${current}"
      current="$(openssl rand -hex 32)"
      [[ ${current} =~ ^[a-f0-9]{64}$ && ${current} != "${previous}" ]] || fail "Could not generate a fresh key"
    fi
    for file in "${files[@]}"; do replace_keys "${file}" "${previous}"; done
    restart_units
    rotate_database || fail "Rotation did not confirm zero remaining values"
    record_phase restart
    for file in "${files[@]}"; do replace_keys "${file}" ""; done
  fi
  restart_units
  rm -- "${state}"
  printf '[rotate] Rotation complete. All services are using the new key.\n'
}

main "$@"
