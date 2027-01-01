# Top-level installation environments stay with the installation. Only the
# public example belongs to the release. Nested fixtures are source files.
release_env_template=.env.example
local_env_glob='.env*'
is_shared_env_path() { [[ $1 == ${local_env_glob} && $1 != "${release_env_template}" ]]; }

tar_env_excludes() {
  local dir=$1 path name
  local -n excludes_out=$2
  excludes_out+=(--no-wildcards)
  for path in "${dir}"/.env*; do
    name=${path##*/}
    if is_shared_env_path "${name}"; then excludes_out+=("--exclude=./${name}"); fi
  done
}

collect_installed_paths() {
  local -n paths_out=$3
  local app_real=$1 source_real=$2
  local setting value top configured_file path
  local -a protected=("${ENV_FILE:-${APP_DIR}/.env.local}" "${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}")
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
      case "${top}" in
        storage|tmp|uploads|downloads|backups|logs) continue ;;
        .git|node_modules|.next|dist) fail "Persistent path overlaps release source: ${top}" ;;
      esac
      [[ ${top} != *[\*\?\[\]\\]* &&
         ( ${source_real} -ef ${app_real} || ( ! -e ${source_real}/${top} && ! -L ${source_real}/${top} ) ) ]] ||
        fail "Persistent path overlaps release source: ${top}"
      [[ ! -L ${app_real}/${top} ]] || fail "Symlinked persistent path requires review: ${top}"
      paths_out+=("${top}")
    done
  done
}

# Use a separate non-login identity for package scripts and builds.
prepare_build_directory() {
  local dir=$1
  [[ ${EUID} == 0 ]] || return 0
  if ! id -u vch-release-build >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin vch-release-build
  fi
  chown -hR vch-release-build:vch-release-build -- "${dir}"
}

as_release_builder() {
  if [[ ${EUID} == 0 ]]; then
    runuser -u vch-release-build -- env HOME="${PWD}/.build-home" "$@"
  else
    "$@"
  fi
}

require_release_source() {
  [[ ${EUID} == 0 && -d $1 ]] || return 0
  local root=$1 dir unsafe
  require_maintenance_path "${root}"
  # Installed data has separate ownership. Privileged drivers, build inputs,
  # repository metadata and top-level configuration belong to the maintainer.
  local paths=()
  while IFS= read -r dir; do
    [[ ! -e ${root}/${dir} && ! -L ${root}/${dir} ]] || paths+=("${root}/${dir}")
  done < "${SCRIPT_DIR}/lib/release-directories.txt"
  [[ ! -e ${root}/.git ]] || paths+=("${root}/.git")
  while IFS= read -r -d '' dir; do paths+=("${dir}"); done < <(find "${root}" -maxdepth 1 \( -type f -o -type l \) -print0)
  if (( ${#paths[@]} )); then
    unsafe="$(find "${paths[@]}" \( -type l -o ! -uid 0 -o -perm /022 \) -print -quit)" || fail "Cannot inspect release source"
    [[ -z ${unsafe} ]] || fail "Maintenance source requires a protected administrator-owned checkout: ${unsafe}"
  fi
}

# Copy build inputs into a private scratch directory. Never hand the privileged
# drivers or repository metadata destined for publication to the build account.
copy_build_inputs() {
  local source=$1 stage=$2 name file
  # The unprivileged build receives a commit ID, never the checkout's .git.
  if [[ -d ${source}/.git ]]; then
    VCH_BUILD_COMMIT="$(git -C "${source}" rev-parse --verify HEAD)"
    export VCH_BUILD_COMMIT
  fi
  while IFS= read -r name; do
    [[ ! -d ${source}/${name} ]] || cp -a -- "${source}/${name}" "${stage}/"
  done < "${SCRIPT_DIR}/lib/release-directories.txt"
  for file in "${source}"/* "${source}"/.[!.]*; do
    [[ -f ${file} && ! -L ${file} ]] || continue
    if is_shared_env_path "${file##*/}"; then continue; fi
    cp --preserve=mode -- "${file}" "${stage}/"
  done
  prepare_build_directory "${stage}"
}

with_public_build_env() (
  local root=$1 primary=${2:-} env_file var
  for env_file in "${root}/.env" "${root}/.env.production" "${root}/.env.local" "${root}/.env.production.local"; do
    [[ -f ${env_file} ]] && load_install_settings "${env_file}"
  done
  if [[ -n ${primary} && -f ${primary} ]]; then
    case "${primary}" in
      "${root}/.env"|"${root}/.env.production"|"${root}/.env.local"|"${root}/.env.production.local") ;;
      *) load_install_settings "${primary}" ;;
    esac
  fi
  for var in ${!NEXT_PUBLIC_*}; do
    export "${var}"
  done
  shift 2
  "$@"
)

build_release() (
  cd -- "$1"
  unset DATABASE_URL PG_DB_PASSWORD AUTH_SESSION_SECRET ADMIN_INITIAL_PASSWORD SSH_WS_SECRET STORAGE_DIRECT_ACCESS_SECRET ARIA2_RPC_SECRET ENCRYPTION_KEY ENCRYPTION_KEY_PREVIOUS
  as_release_builder npm ci --include=dev
  DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" as_release_builder npm run prisma:generate
  export VCONTROLHUB_ALLOW_BUILD=1 NEXT_TELEMETRY_DISABLED="${NEXT_TELEMETRY_DISABLED:-1}"
  with_public_build_env "${APP_DIR}" "${ENV_FILE}" as_release_builder npm run build
  as_release_builder npm run build:runtime
  rm -rf -- .next/cache
)

copy_build_artifacts() {
  local stage=$1 target=$2 name
  for name in node_modules .next dist; do
    [[ -d ${stage}/${name} && ! -L ${stage}/${name} ]] || fail "Missing build directory: ${name}"
    [[ ! -e ${target}/${name} && ! -L ${target}/${name} ]] || fail "Build destination already occupied: ${name}"
    cp -a --no-preserve=ownership,xattr -- "${stage}/${name}" "${target}/"
    chmod -R a+rX,go-w,a-s -- "${target}/${name}"
  done
}

verify_build_artifacts() {
  local root=$1 build=${2:-$1} file
  if [[ -f ${root}/deploy/runtime-assets.mjs ]]; then
    # The driver owns the verifier. The staged program only supplies data.
    node "${SCRIPT_DIR}/runtime-assets.mjs" "${root}" "${build}"
    return
  fi
  # compat(remove by 2027-06-30): pinned releases can predate the shared runtime inventory.
  for file in .next/BUILD_ID dist/server.js dist/worker.js dist/ssh-ws-proxy.js; do
    [[ -s ${build}/${file} ]] || fail "Missing release artifact: ${file}"
  done
}

# A failed rollback can leave a journal after the runner has released its PID lock.
restore_pending() {
  [[ -e ${APP_DIR}/.restore.lock || -e ${APP_DIR}/.restore-files.jsonl ]]
}

# The lock inode remains stable across releases. Restore also consults the PID
# while the deployment owns the lock, including recovery after an interrupted stop.
begin_deployment() {
  prefix=$1
  proxy_saved=0
  work="" old="" stage_dir="" cutover=0 restore_settings=0 started_new=0 units_written=0 lock=""
  core_units=("${prefix}-next.service" "${prefix}-worker.service" "${prefix}-ssh-ws.service")
  managed_units=() active_units=()
  if [[ -z ${DESTDIR:-} ]]; then
    lock="${DEPLOY_LOCK:-/run/lock/vcontrolhub-deploy.lock}"
    mkdir -p -- "$(dirname "${lock}")"
    exec 9>>"${lock}"
    flock -n 9 || { warn "Another deployment is running (${lock})"; exit 75; }
    printf '%s\n' "$$" > "${lock}"
  fi
  trap finish_deployment EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  if restore_pending; then
    warn "An installation restore is in progress or stopped unfinished in ${APP_DIR}"
    exit 75
  fi
}

# A running daemon must keep its files throughout both renames and a possible rollback.
check_kept_aria2() {
  [[ ${keep_aria2} == 1 ]] || return 0
  local unit="${prefix}-aria2.service" runtime="${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}" pid dir app
  [[ "$(systemctl show "${unit}" -p ActiveState --value)" == active ]] || fail "UPGRADE_KEEP_ARIA2 requires an active ${unit}"
  pid="$(systemctl show "${unit}" -p MainPID --value)"
  [[ ${pid} =~ ^[1-9][0-9]*$ && ${pid} == "${kept_aria2_pid:-${pid}}" ]] || fail "UPGRADE_KEEP_ARIA2 lost the running ${unit} process"
  [[ -z ${kept_aria2_pid} ]] || return 0
  [[ "$(listen_setting "${runtime}" ARIA2_MANAGED_EXTERNALLY)" =~ ^(1|true)$ ]] || fail "UPGRADE_KEEP_ARIA2 requires an externally managed relay"
  dir="$(listen_setting "${runtime}" ARIA2_RPC_DIR)"
  app="$(realpath -e -- "${APP_DIR}")"
  [[ ${dir} == /* && -d ${dir} && ${dir%/} == "$(realpath -e -- "${dir}")" && ${dir%/} != "${app}" && ${dir} != "${app}/"* ]] ||
    fail "UPGRADE_KEEP_ARIA2 requires a real ARIA2_RPC_DIR outside APP_DIR"
  [[ -w ${dir} && "$(stat -c %a:%u -- "${dir}")" == "700:$(stat -c %u -- "/proc/${pid}")" ]] ||
    fail "UPGRADE_KEEP_ARIA2 requires the running relay's own private, writable ARIA2_RPC_DIR"
  grep -Fzxq -- "--conf-path=${dir}/aria2.unit.conf" "/proc/${pid}/cmdline" ||
    fail "UPGRADE_KEEP_ARIA2 requires the running relay to use the configured ARIA2_RPC_DIR"
  kept_aria2_pid="${pid}"
  log "Keeping ${unit} running (PID ${pid}); launcher changes apply on its next start"
}

remember_units() {
  local mode=$1 preserve_relay=${2:-0} unit state load
  for unit in "${prefix}-backup.timer" "${core_units[@]}" "${prefix}-aria2.service"; do
    # Omit a preserved relay from both the cutover and rollback stop lists.
    if [[ ${mode} == upgrade && ${preserve_relay} == 1 && ${unit} == "${prefix}-aria2.service" ]]; then continue; fi
    load="$(systemctl show "${unit}" -p LoadState --value)" || [[ ${load} == not-found ]] || fail "Cannot query ${unit}"
    if [[ ${load} == not-found ]]; then
      [[ ${mode} == install || ${unit} == "${prefix}-aria2.service" || ${unit} == "${prefix}-backup.timer" ]] && continue
    fi
    [[ ${load} == loaded ]] || fail "Cannot determine installed unit: ${unit} (${load})"
    state="$(systemctl show "${unit}" -p ActiveState --value)"
    case "${state}" in
      active) active_units+=("${unit}") ;;
      inactive|failed) ;;
      *) fail "Unit ${unit} is in a transitional state: ${state}" ;;
    esac
    managed_units+=("${unit}")
  done
}

quiesce_units() {
  if [[ ${SKIP_RESTART:-0} == 1 && ${#active_units[@]} != 0 ]]; then fail "SKIP_RESTART requires stopped services"; fi
  # Arm recovery before the first stop, which can itself partially succeed.
  cutover=1
  if (( ${#active_units[@]} )); then systemctl stop "${active_units[@]}"; fi
  local backup="${prefix}-backup.service" load backup_state
  load="$(systemctl show "${backup}" -p LoadState --value)" || [[ ${load} == not-found ]] || fail "Cannot query ${backup}"
  if [[ ${load} == not-found ]]; then return 0; fi
  [[ ${load} == loaded ]] || fail "Cannot determine installed unit: ${backup} (${load})"
  backup_state="$(systemctl show "${backup}" -p ActiveState --value)"
  [[ ${backup_state} == inactive || ${backup_state} == failed ]] || fail "Backup service is busy"
}

# Rename on the installation filesystem. Recording which side exists also
# handles interruption between the two moves and a first install with no old path.
publish_path() {
  local live=$1 new=$2 saved=$3
  if [[ -e ${live} || -L ${live} ]]; then mv -T -- "${live}" "${saved}"; fi
  mv -T -- "${new}" "${live}"
}

restore_path() {
  local live=$1 new=$2 saved=$3
  if [[ ! -e ${new} && ! -L ${new} ]]; then mv -T -- "${live}" "${new}" || return 1; fi
  if [[ -e ${saved} || -L ${saved} ]]; then mv -T -- "${saved}" "${live}" || return 1; fi
}

recover_deployment() {
  if (( !cutover )); then
    restore_release || return 1
    return 0
  fi
  warn "Deployment failed. Restoring previous code and service state. Database migrations are retained." \
    "If a snapshot was taken, use the location reported in the migration log."
  if (( started_new )) && ! systemctl stop "${managed_units[@]}"; then
    warn "Could not quiesce the candidate"
    return 1
  fi
  if (( units_written )); then restore_units || return 1; fi
  restore_release || return 1
  local failed=0
  if (( ${#active_units[@]} )); then
    systemctl start "${active_units[@]}" || { warn "Old code restored; service recovery failed (${active_units[*]})"; failed=1; }
  fi
  if (( proxy_saved )); then restore_proxy || failed=1; fi
  return "${failed}"
}

finish_deployment() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP
  if (( cutover || restore_settings )) && ! recover_deployment; then
    warn "Recovery incomplete; files retained in ${work}"
    status=1
  elif [[ -n ${work} && ! -d ${old:-} ]]; then
    rm -rf -- "${work}" || warn "Could not remove ${work}"
  fi
  cleanup_build_stage "${stage_dir}" || warn "Could not remove ${stage_dir}"
  if [[ -n ${lock} ]]; then : > "${lock}"; fi
  exit "${status}"
}
