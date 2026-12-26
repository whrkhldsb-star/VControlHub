# shellcheck shell=bash
# Renders the systemd units of an installation from the templates of its release.

shell_escape_sed_replacement() {
 # Escape &, \, /, #, and | for use in sed replacement strings.
 # Also escape newlines (rare in secrets but breaks sed if present).
 printf '%s' "$1" | sed -e 's/[&\/#|]/\\&/g'
}

# Read saved paths using the same data parser used before source synchronization.
env_file_value() {
  listen_setting "${ENV_FILE}" "$1"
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

# The application's own data directories, where the environment file names them (beside the file history by
# default): uploaded images and VPS backups.
app_data_dirs() {
  local image_upload_dir vch_storage_root
  image_upload_dir="$(env_file_value IMAGE_UPLOAD_DIR)"
  vch_storage_root="$(env_file_value VCH_STORAGE_ROOT)"
  [ -z "${image_upload_dir}" ] || printf '%s\n' "${image_upload_dir}"
  [ -z "${vch_storage_root}" ] || printf '%s\n' "${vch_storage_root%/}/storage/vps-backups"
}

# Writes the units of the templates in $1 into $2 for the installation the variables in scope describe: APP_DIR,
# APP_SLUG, SITE_NAME, SERVICE_PREFIX, APP_USER, RUNTIME_ENV_FILE, NEXT_PORT, SSH_WS_PORT, SKIP_DOCKER and the data
# directories. $3 is the Node.js the services run, $4 their PATH.
render_units() {
  local templates=$1 out=$2 node_bin=$3 systemd_path=$4
  local quick_service_read_write_paths="" custom_data_paths aria2_data_paths app_dirs=()
  if [ "${SKIP_DOCKER}" != "1" ]; then
    # Optional ("-"): the installer makes some fifty directories under /opt for services that may never be
    # installed; one removed by hand must not keep the application from starting.
    quick_service_read_write_paths=" $(quick_service_host_paths | sed 's|^|-|' | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  fi
  # The web process and the worker share the application's own data directories, so both must write there.
  mapfile -t app_dirs < <(app_data_dirs)
  custom_data_paths="$(custom_data_read_write_paths "${STORAGE_ROOT:-}" "${BACKUP_DIR:-}" "${ARIA2_RPC_DIR:-}" "${FILE_VERSION_DIR:-}" "$(env_file_value MEDIA_UPLOAD_TMP_DIR)" "$(env_file_value MEDIA_THUMB_CACHE_DIR)" "${app_dirs[@]}")"
  [ -z "${custom_data_paths}" ] || quick_service_read_write_paths="${quick_service_read_write_paths} ${custom_data_paths}"
  aria2_data_paths="$(custom_data_read_write_paths "${ARIA2_RPC_DIR:-}")"
  [ -z "${aria2_data_paths}" ] || aria2_data_paths=" ${aria2_data_paths}"
  local escaped_site_name escaped_read_write_paths escaped_aria2_data_paths
  # A site name may hold "&" or "|" ("R&D"): raw in a sed replacement, the first printed the placeholder back and
  # the second stopped the installer after the build.
  escaped_site_name="$(shell_escape_sed_replacement "${SITE_NAME}")"
  escaped_read_write_paths="$(shell_escape_sed_replacement "${quick_service_read_write_paths}")"
  escaped_aria2_data_paths="$(shell_escape_sed_replacement "${aria2_data_paths}")"
  local svc src units=()
  for svc in next worker ssh-ws aria2; do
    src="${templates}/${APP_SLUG}-${svc}.service.example"
    # Custom APP_SLUG installs have no slug-named templates in the repo;
    # fall back to the canonical shipped templates.
    [ -f "${src}" ] || src="${templates}/vcontrolhub-${svc}.service.example"
    if [ "${svc}" = "aria2" ] && [ ! -f "${src}" ]; then
      warn "aria2 systemd template not found; the application will spawn aria2 itself (unconfined)"
      continue
    fi
    [ -f "${src}" ] || fail "Systemd template not found: ${src}"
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
    units+=("${src}" "${SERVICE_PREFIX}-${svc}.service")
  done
  local backup_kind
  for backup_kind in service timer; do
    src="${templates}/${APP_SLUG}-backup.${backup_kind}.example"
    [ -f "${src}" ] || src="${templates}/vcontrolhub-backup.${backup_kind}.example"
    [ -f "${src}" ] || { warn "backup ${backup_kind} template not found; nightly backups stay unscheduled"; continue; }
    units+=("${src}" "${SERVICE_PREFIX}-backup.${backup_kind}")
  done
  local i
  for (( i = 0; i < ${#units[@]}; i += 2 )); do
    sed \
      -e "s|{{SITE_NAME}}|${escaped_site_name}|g" \
      -e "s|{{APP_DIR}}|${APP_DIR}|g" \
      -e "s|{{RUNTIME_ENV_FILE}}|${RUNTIME_ENV_FILE}|g" \
      -e "s|{{SYSTEMD_PATH}}|${systemd_path}|g" \
      -e "s|{{NODE_BIN}}|${node_bin}|g" \
      -e "s|{{NEXT_PORT}}|${NEXT_PORT}|g" \
      -e "s|{{SSH_WS_PORT}}|${SSH_WS_PORT}|g" \
      -e "s|{{APP_USER}}|${APP_USER}|g" \
      -e "s|{{APP_SLUG}}|${APP_SLUG}|g" \
      -e "s|{{QUICK_SERVICE_READ_WRITE_PATHS}}|${escaped_read_write_paths}|g" \
      -e "s|{{ARIA2_DATA_READ_WRITE_PATHS}}|${escaped_aria2_data_paths}|g" \
      -e "s|{{SERVICE_PREFIX}}|${SERVICE_PREFIX}|g" \
      -e "s|{{BACKUP_DIR}}|${BACKUP_DIR:-/var/backups/${APP_SLUG}}|g" \
      "${units[i]}" > "${out}/${units[i + 1]}"
    chmod 0644 "${out}/${units[i + 1]}"
  done
}

# Package installation may itself start the proxy. Take the snapshot before
# apt or the installer can switch ports, site links or service enablement.
save_proxy_state() {
  proxy_root=$1 proxy_service=caddy proxy_restarted=0
  proxy_stopped=() proxy_disabled=() proxy_files=(caddy/Caddyfile)
  if [[ ${SKIP_CADDY} == 1 || -z ${DOMAIN} ]]; then
    proxy_service=apache2
    proxy_files=(apache2/sites-available/next-proxy.conf apache2/sites-enabled/{000-default,next-proxy}.conf)
    local module
    for module in proxy proxy_http proxy_wstunnel rewrite headers; do
      proxy_files+=("apache2/mods-enabled/${module}.load" "apache2/mods-enabled/${module}.conf")
    done
  fi
  proxy_active=0 proxy_enabled=0
  if systemctl is-active --quiet "${proxy_service}"; then proxy_active=1; fi
  if systemctl is-enabled --quiet "${proxy_service}"; then proxy_enabled=1; fi
  local file
  for file in "${proxy_files[@]}"; do
    if [[ -e ${proxy_root}/${file} || -L ${proxy_root}/${file} ]]; then
      mkdir -p -- "${work}/proxy/${file%/*}"
      cp -a -- "${proxy_root}/${file}" "${work}/proxy/${file}"
    fi
  done
  proxy_saved=1
}

stop_proxy_owner() {
  proxy_stopped+=("$1")
  systemctl stop "$1"
  if systemctl is-enabled --quiet "$1"; then
    proxy_disabled+=("$1")
    systemctl disable "$1"
  fi
}

restore_proxy() {
  local file failed=0
  if (( !proxy_active )) && systemctl is-active --quiet "${proxy_service}"; then
    systemctl stop "${proxy_service}" || failed=1
  fi
  for file in "${proxy_files[@]}"; do
    if [[ -e ${work}/proxy/${file} || -L ${work}/proxy/${file} ]]; then
      cp -a --remove-destination -- "${work}/proxy/${file}" "${proxy_root}/${file}" || failed=1
    else
      rm -f -- "${proxy_root}/${file}" || failed=1
    fi
  done
  if (( !proxy_enabled )) && systemctl is-enabled --quiet "${proxy_service}"; then
    systemctl disable "${proxy_service}" || failed=1
  fi
  if (( proxy_active && proxy_restarted )); then systemctl reload-or-restart "${proxy_service}" || failed=1; fi
  if (( ${#proxy_disabled[@]} )); then systemctl enable "${proxy_disabled[@]}" || failed=1; fi
  if (( ${#proxy_stopped[@]} )); then systemctl start "${proxy_stopped[@]}" || failed=1; fi
  return "${failed}"
}

# Keep the installer's previous unit files through the readiness checks. Reuse
# the upgrader's recovery path for both replacements and newly added units.
save_installed_units() {
  units_dir=$1 units_added=() units_saved=() units_disabled=()
  local name saved="${work}/units.installed" dropin="${prefix}-next.service.d/10-workers.conf"
  mkdir -- "${saved}"
  for name in "${core_units[@]}" "${prefix}-aria2.service" "${prefix}-backup.service" "${prefix}-backup.timer"; do
    [[ ! -L ${units_dir}/${name} ]] || fail "Refusing to replace a symlinked unit: ${name}"
    if [[ -f ${units_dir}/${name} ]]; then
      cp -a -- "${units_dir}/${name}" "${saved}/"
      units_saved+=("${name}")
    else
      units_added+=("${name}")
    fi
  done
  if [[ -f ${units_dir}/${dropin} && ! -L ${units_dir}/${dropin} ]]; then
    mkdir -- "${saved}/${dropin%/*}"
    cp -a -- "${units_dir}/${dropin}" "${saved}/${dropin}"
    units_saved+=("${dropin}")
  fi
}

install_systemd() {
  if [ "${SKIP_SYSTEMD}" = "1" ]; then
    warn "Skipping systemd unit installation"
    return
  fi
  log "Installing systemd units"
  local templates="${APP_DIR}/deploy/systemd" unit_dir="${DESTDIR}/etc/systemd/system"
  if [ -n "${DESTDIR}" ]; then
    case "${DESTDIR}" in
      /tmp/*|/var/tmp/*) ;;
      *) fail "Refusing to install systemd units with DESTDIR=${DESTDIR}. DESTDIR is only for isolated installer tests under /tmp or /var/tmp." ;;
    esac
    [ "${SKIP_RESTART}" = "1" ] || fail "Refusing to install with DESTDIR=${DESTDIR} unless SKIP_RESTART=1. DESTDIR is for isolated installer tests only."
    [ "${INSTALL_SYSTEMD_UNITS:-0}" = "1" ] || fail "Refusing to write systemd units with DESTDIR=${DESTDIR} unless INSTALL_SYSTEMD_UNITS=1. Use isolated unit-render tests only; never export DESTDIR into a live deployment shell."
    case "${templates}" in
      /tmp/*|/var/tmp/*) ;;
      *) fail "Refusing to use production systemd template source ${templates} while DESTDIR=${DESTDIR}. Test templates must live inside the isolated temp app dir." ;;
    esac
  else
    case "${APP_DIR}" in
      /tmp/*|/var/tmp/*) fail "Refusing to install live systemd units from temporary APP_DIR=${APP_DIR}. Use DESTDIR for isolated installer tests." ;;
    esac
  fi
  local node_bin npm_bin npx_bin dir unit
  node_bin="$(resolve_node_tool node)"
  npm_bin="$(resolve_node_tool npm)"
  npx_bin="$(resolve_node_tool npx)"
  if [ -z "${DESTDIR}" ]; then
    while IFS= read -r dir; do
      [[ ${dir} != /* ]] || install -d -m 0750 -o "${APP_USER}" -g "${APP_USER}" "${dir}"
    done < <(app_data_dirs)
  fi
  mkdir -p "${unit_dir}"
  if [[ -z ${DESTDIR} ]]; then units_written=1; fi
  for unit in next.service worker.service ssh-ws.service aria2.service backup.service backup.timer; do
    # Remove immutable flag if present (from hardening or previous deployment)
    chattr -i "${unit_dir}/${SERVICE_PREFIX}-${unit}" 2>/dev/null || true
  done
  render_units "${templates}" "${unit_dir}" "${node_bin}" "$(build_systemd_path "${node_bin}" "${npm_bin}" "${npx_bin}")"
  for unit in next worker ssh-ws aria2; do
    [ -f "${unit_dir}/${SERVICE_PREFIX}-${unit}.service" ] || continue
    systemd-analyze verify "${unit_dir}/${SERVICE_PREFIX}-${unit}.service" >/dev/null 2>&1 || warn "systemd-analyze verify reported warnings for ${unit_dir}/${SERVICE_PREFIX}-${unit}.service"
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
  fi
}

enable_installed_units() {
  local unit enable_units=("${core_units[@]}") now=(--now)
  [[ ! -f ${units_dir}/${prefix}-aria2.service ]] || enable_units+=("${prefix}-aria2.service")
  # One enable invocation can install some of the wants links before failing.
  for unit in "${enable_units[@]}" "${prefix}-backup.timer"; do
    if ! systemctl is-enabled --quiet "${unit}"; then units_disabled+=("${unit}"); fi
  done
  systemctl enable "${enable_units[@]}"
  if [[ -f ${units_dir}/${prefix}-backup.timer ]]; then
    if [[ ${SKIP_RESTART} == 1 ]]; then now=(); fi
    systemctl enable "${now[@]}" "${prefix}-backup.timer" || warn "Could not enable ${prefix}-backup.timer"
  fi
}

# An upgrade writes the units the installation has from the templates of the release it installs, with the values
# of the environment file as the installer reads it or, where that holds none, of the installed units. Where these
# disagree the units stay as they are, and the upgrade says so: a wrong value takes the site down at the next start.

# The last KEY=value line of a unit file.
unit_setting() {
  [[ -f $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

# A setting of the environment file, else the installed one, else the default; refused when both are set and differ.
agreed_setting() {
  local configured
  configured="$(env_file_value "$1")"
  [[ -z ${configured} || -z $2 || ${configured} == "$2" ]] || return 1
  printf '%s' "${configured:-${2:-${3:-}}}"
}

keep_units() {
  units_note="The systemd units were left as they are: $1." units_plan=() units_added=()
}

# A path the installed unit $1 may write stays writable in the rendered one $2 while it exists on the host: losing
# it takes write access from a running service.
keep_written_paths() {
  local path bare known kept="" entries=()
  # Paths compare without their "-" (optional) and "+" marks.
  known=" $(sed -n 's/^ReadWritePaths=//p' "$2" | tr ' ' '\n' | sed 's/^[-+]*//' | tr '\n' ' ') "
  read -ra entries <<< "$(sed -n 's/^ReadWritePaths=//p' "$1" | tr '\n' ' ')"
  for path in "${entries[@]}"; do
    bare="${path#"${path%%[!-+]*}"}"
    [[ ${known} != *" ${bare} "* && -e ${bare} ]] || continue
    known+="${bare} " kept+=" ${path}"
  done
  [[ -n ${kept} ]] || return 0
  awk -v kept="${kept}" '!done && /^ReadWritePaths=/ { $0 = $0 kept; done = 1 } 1' "$2" > "$2.paths"
  mv -- "$2.paths" "$2"
}

# The lines of the installed unit $3 that neither the new unit $1 nor the replaced release's $2 holds.
unexplained_lines() {
  awk '
    { line = $0; sub(/^[[:space:]]+/, "", line); sub(/[[:space:]]+$/, "", line) }
    line == "" || line ~ /^[#;]/ || line ~ /^ReadWritePaths=/ { next }
    FILENAME != ARGV[3] { known[line] = 1; next }
    !(line in known) { known[line] = 1; print line }
  ' "$1" "$2" "$3"
}

# Before anything stops: renders the units of the new release into the work directory and has systemd check them.
# A unit systemd refuses ends the upgrade here.
prepare_units() {
  units_dir="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}" units_plan=() units_added=() units_saved=() units_disabled=() units_note="" units_report=""
  local next="${units_dir}/${prefix}-next.service" runtime_env="${RUNTIME_ENV_FILE:-${APP_DIR}/.env.runtime}"
  local start node_bin installed_env user next_port ssh_ws_port site description systemd_path listed path skip_docker=1
  [[ -f ${next} && ! -L ${next} ]] || { keep_units "there is no unit file ${next}"; return 0; }
  [[ -d ${candidate}/deploy/systemd ]] || { keep_units "this release has no unit templates"; return 0; }
  start="$(unit_setting "${next}" ExecStart)"
  node_bin="${start%% *}"
  [[ ${start} == "${node_bin} ${APP_DIR}/dist/server.js" && ${node_bin} == /* && -x ${node_bin} ]] ||
    { keep_units "${next} does not start ${APP_DIR}/dist/server.js with an executable Node.js"; return 0; }
  installed_env="$(unit_setting "${next}" EnvironmentFile)"
  [[ "$(unit_setting "${next}" WorkingDirectory)" == "${APP_DIR}" && ${installed_env#-} == "${runtime_env}" ]] ||
    { keep_units "${next} does not run in ${APP_DIR} with ${runtime_env}"; return 0; }
  user="$(agreed_setting APP_USER "$(unit_setting "${next}" User)")" && [[ -n ${user} ]] ||
    { keep_units "APP_USER in ${ENV_FILE} is not the User= of ${next}"; return 0; }
  next_port="$(agreed_setting NEXT_PORT "$(unit_setting "${next}" Environment=PORT)" 3000)" ||
    { keep_units "NEXT_PORT in ${ENV_FILE} is not the PORT of ${next}"; return 0; }
  ssh_ws_port="$(agreed_setting SSH_WS_PORT "$(unit_setting "${units_dir}/${prefix}-ssh-ws.service" Environment=SSH_WS_PORT)" 3001)" ||
    { keep_units "SSH_WS_PORT in ${ENV_FILE} is not the one of ${prefix}-ssh-ws.service"; return 0; }
  site="$(env_file_value SITE_NAME)"
  description="$(unit_setting "${next}" Description)"
  [[ -n ${site} || ${description} != *" Next.js application" ]] || site="${description% Next.js application}"
  systemd_path="$(unit_setting "${next}" Environment=PATH)"
  [[ -n ${systemd_path} ]] || systemd_path="$(build_systemd_path "${node_bin}" "${node_bin}" "${node_bin}")"
  # An installation made without Quick Services (SKIP_DOCKER=1) lists none of their directories.
  listed=" $(sed -n 's/^ReadWritePaths=//p' "${next}" | tr '\n' ' ') "
  while IFS= read -r path; do
    if [[ ${listed} == *" ${path} "* || ${listed} == *" -${path} "* ]]; then skip_docker=0; break; fi
  done < <(quick_service_host_paths)
  mkdir -- "${work}/units" "${work}/units.replaced"
  (
    APP_SLUG="$(env_file_value APP_SLUG)"
    APP_SLUG="${APP_SLUG:-${prefix}}" SITE_NAME="${site:-${APP_NAME}}" SERVICE_PREFIX="${prefix}" APP_USER="${user}"
    NEXT_PORT="${next_port}" SSH_WS_PORT="${ssh_ws_port}" RUNTIME_ENV_FILE="${runtime_env}" SKIP_DOCKER="${skip_docker}"
    STORAGE_ROOT="$(env_file_value STORAGE_ROOT)" BACKUP_DIR="$(env_file_value BACKUP_DIR)"
    ARIA2_RPC_DIR="$(env_file_value ARIA2_RPC_DIR)" FILE_VERSION_DIR="$(env_file_value FILE_VERSION_DIR)"
    render_units "${candidate}/deploy/systemd" "${work}/units" "${node_bin}" "${systemd_path}"
    # Only to tell the lines of the installed units that neither release explains.
    (render_units "${APP_DIR}/deploy/systemd" "${work}/units.replaced" "${node_bin}" "${systemd_path}") 2>/dev/null || true
  )
  local file name backup_missing=1 replaced line verified
  for name in "${prefix}-backup.service" "${prefix}-backup.timer"; do
    [[ ! -e ${units_dir}/${name} && ! -L ${units_dir}/${name} && -f ${work}/units/${name} ]] || backup_missing=0
  done
  for file in "${work}/units"/*; do
    name="${file##*/}"
    if [[ -L ${units_dir}/${name} || ( -e ${units_dir}/${name} && ! -f ${units_dir}/${name} ) ]]; then
      keep_units "${units_dir}/${name} is not a plain file"; return 0
    elif [[ -f ${units_dir}/${name} ]]; then
      [[ -w ${units_dir}/${name} ]] || { keep_units "${units_dir}/${name} cannot be written"; return 0; }
      keep_written_paths "${units_dir}/${name}" "${file}"
      units_plan+=("${name}")
    elif (( backup_missing )) && [[ ${name} == "${prefix}-backup."* ]]; then
      # The installer makes the nightly backup; an installation from before it had none.
      units_plan+=("${name}") units_added+=("${name}")
    else
      rm -- "${file:?}"
    fi
  done
  [[ -w ${units_dir} ]] || { keep_units "${units_dir} cannot be written"; return 0; }
  if ! verified="$(systemd-analyze verify "${units_plan[@]/#/${work}/units/}" 2>&1)"; then
    printf '%s\n' "${verified}" >&2
    fail "systemd-analyze refused the units of this release; nothing was stopped or changed"
  fi
  for name in "${units_plan[@]}"; do
    [[ -f ${units_dir}/${name} ]] || continue
    replaced="${work}/units.replaced/${name}"
    [[ -f ${replaced} ]] || replaced=/dev/null
    while IFS= read -r line; do
      units_report+="  ${name}: ${line}"$'\n'
    done < <(unexplained_lines "${work}/units/${name}" "${replaced}" "${units_dir}/${name}")
  done
}

# Once the new release is in place and before anything starts: saves the files the new units replace and writes them.
install_units() {
  (( ${#units_plan[@]} )) || return 0
  local name role dropin saved="${work}/units.installed" dropins=()
  mkdir -- "${saved}"
  for name in "${units_plan[@]}"; do
    if [[ -f ${units_dir}/${name} ]]; then cp -a -- "${units_dir}/${name}" "${saved}/"; units_saved+=("${name}"); fi
  done
  # compat(remove by 2027-06-30): older upgrades wrote the start check as this drop-in; only their exact file goes.
  cat > "${work}/aria2-check.conf" <<'UNIT'
[Service]
ExecStartPre=/usr/bin/env node --input-type=module -e "import fs from 'node:fs'; if (fs.existsSync('deploy/check-aria2-secret.mjs')) await import('./deploy/check-aria2-secret.mjs')"
UNIT
  for role in next worker; do
    dropin="${prefix}-${role}.service.d/25-vcontrolhub-aria2-check.conf"
    [[ " ${units_plan[*]} " == *" ${prefix}-${role}.service "* && -f ${units_dir}/${dropin} && ! -L ${units_dir}/${dropin} ]] || continue
    cmp -s -- "${units_dir}/${dropin}" "${work}/aria2-check.conf" || continue
    mkdir -p -- "${saved}/${dropin%/*}"
    cp -a -- "${units_dir}/${dropin}" "${saved}/${dropin}"
    dropins+=("${dropin}") units_saved+=("${dropin}")
  done
  units_written=1
  for name in "${units_plan[@]}"; do install -m 0644 -T -- "${work}/units/${name}" "${units_dir}/${name}"; done
  for dropin in "${dropins[@]}"; do rm -- "${units_dir:?}/${dropin:?}"; done
  systemctl daemon-reload
}

# When the upgrade fails: the replaced files come back and the added units go.
restore_units() {
  (( units_written )) || return 0
  local name
  for name in "${units_disabled[@]}"; do
    if systemctl is-enabled --quiet "${name}"; then systemctl disable "${name}" || return 1; fi
  done
  for name in "${units_added[@]}"; do rm -f -- "${units_dir:?}/${name:?}" || return 1; done
  # File by file: a copy of the saved folder itself would give the unit directory its mode, owner and times.
  for name in "${units_saved[@]}"; do
    if [[ ${name} == */* ]]; then mkdir -p -- "${units_dir}/${name%/*}" || return 1; fi
    cp -a -- "${work}/units.installed/${name}" "${units_dir}/${name}" || return 1
  done
  systemctl daemon-reload
}

# Once the upgrade went through: the replaced files stay with the archived release $1; an added timer is enabled.
complete_units() {
  (( units_written )) || return 0
  local now=(--now)
  mv -T -- "${work}/units.installed" "$1/systemd-units"
  if [[ " ${units_added[*]} " == *" ${prefix}-backup.timer "* ]]; then
    [[ ${SKIP_RESTART:-0} != 1 ]] || now=()
    systemctl enable "${now[@]}" "${prefix}-backup.timer" || warn "Could not enable ${prefix}-backup.timer; nightly backups stay unscheduled"
  fi
}

# What happened to the units, said once at the end; $1 is the archived release.
report_units() {
  if [[ -n ${units_note} ]]; then warn "${units_note}"; return 0; fi
  (( units_written )) || return 0
  log "Wrote ${units_plan[*]} from the templates of this release; the files they replaced are in $1/systemd-units"
  [[ -n ${units_report} ]] || return 0
  warn "These lines of the replaced units are in the templates of neither release and were not kept:"
  printf '%s' "${units_report}" >&2
  warn "Settings of your own belong in a drop-in, which upgrades keep: systemctl edit <unit>"
}
