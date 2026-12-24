# shellcheck shell=bash
# Renders the systemd units of an installation from the templates of its release.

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
  # Install both units before enabling the recovery backup timer.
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
    [ ! -f "/etc/systemd/system/${SERVICE_PREFIX}-backup.timer" ] || systemctl enable --now "${SERVICE_PREFIX}-backup.timer" || warn "could not enable ${SERVICE_PREFIX}-backup.timer"
  fi
}
