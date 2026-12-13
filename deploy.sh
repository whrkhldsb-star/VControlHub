#!/usr/bin/env bash
# VControlHub 热部署脚本
# - 在独立目录构建，在线服务持续运行
# - 保留上一版本运行产物，再短暂切换服务
# - 验证 SSH 协议和 smoke test，失败恢复上一版本产物
#
# 用法: sudo bash deploy.sh
set -euo pipefail
DEPLOY_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Agent shells (Hermes) often export umask 077; force a sane deploy umask so
# any root-touched helper files are not left world-unreadable.
umask 022

DEPLOY_LOCK="${DEPLOY_LOCK:-/run/lock/vcontrolhub-deploy.lock}"
mkdir -p "$(dirname "$DEPLOY_LOCK")"
# Record PID so operators can tell a live lock from a leftover empty file.
# flock still provides mutual exclusion; the PID file is diagnostic only.
exec 9>>"$DEPLOY_LOCK"
if ! flock -n 9; then
	holder="$(tr -d '\n' <"$DEPLOY_LOCK" 2>/dev/null || true)"
	echo "ERROR: another VControlHub deployment/build is already running ($DEPLOY_LOCK holder_pid=${holder:-unknown})"
	exit 75
fi
: >"$DEPLOY_LOCK"
printf '%s\n' "$$" >&9
# Keep the lock inode: unlinking it lets later deploys lock a different file.
# Clear the diagnostic PID while still holding the lock, then release it.
release_deploy_lock() {
	# best-effort: never fail the main trap path; idempotent
	if [ "${DEPLOY_LOCK_RELEASED:-0}" = "1" ]; then
		return 0
	fi
	DEPLOY_LOCK_RELEASED=1
	: >"$DEPLOY_LOCK"
	flock -u 9 2>/dev/null || true
}

APP_DIR="${APP_DIR:-/opt/VControlHub}"

# A restore in progress (scripts/restore.mjs or restore-files.sh) holds
# $APP_DIR/.restore.lock. Deploying over it would restart the services the
# restore needs stopped and swap the tree it is writing. A lock whose owner is
# dead on this host is only reported; restore.mjs reclaims it itself.
RESTORE_LOCK="$APP_DIR/.restore.lock"
if [ -d "$RESTORE_LOCK" ]; then
	restore_pid="$(sed -n 's/^pid=//p' "$RESTORE_LOCK/owner" 2>/dev/null | head -n 1)"
	restore_host="$(sed -n 's/^host=//p' "$RESTORE_LOCK/owner" 2>/dev/null | head -n 1)"
	if [ "$restore_host" = "$(hostname)" ] && [ -n "$restore_pid" ] && ! kill -0 "$restore_pid" 2>/dev/null; then
		echo "WARN: stale restore lock $RESTORE_LOCK (pid $restore_pid is gone); continuing"
	else
		echo "ERROR: a restore is in progress ($RESTORE_LOCK, pid ${restore_pid:-unknown} on ${restore_host:-unknown}); wait for it to finish"
		# Give the lock back empty: a stale PID here would make restore.mjs
		# believe a deployment is running once the number is reused.
		release_deploy_lock
		exit 75
	fi
fi
SYSTEMD_UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
stage_dir=""
rollback_dir=""
aria2_unit_ready=0
aria2_changed=0
aria2_was_active=0
aria2_was_enabled=0
aria2_env_targets=()
artifacts_promoted=0
units_saved=0
worker_was_present=0
worker_was_active=0
worker_was_enabled=0
worker_enabled_by_deploy=0
service_stopped=0
DEPLOY_LOCK_RELEASED=0

on_exit() {
	status=$?
	if [ "$status" -ne 0 ] && [ "$artifacts_promoted" -eq 1 ]; then
		echo "==> 部署验证失败，恢复上一版本运行产物"
		systemctl stop "$SERVICE_NAME" "$WORKER_SERVICE_NAME" "$SSH_SERVICE_NAME" || true
		for artifact in .next dist node_modules; do
			if [ -e "$rollback_dir/$artifact" ] || [ -L "$rollback_dir/$artifact" ]; then
				# Keep the rejected candidate for diagnosis; restore the complete
				# previous artifact instead of restarting a partial build.
				[ ! -e "$APP_DIR/$artifact" ] || mv -T "$APP_DIR/$artifact" "$rollback_dir/rejected-${artifact#.}"
				mv "$rollback_dir/$artifact" "$APP_DIR/$artifact"
			elif [ ! -e "$rollback_dir/candidate/$artifact" ] && [ -e "$APP_DIR/$artifact" ]; then
				mv -T "$APP_DIR/$artifact" "$rollback_dir/rejected-${artifact#.}"
			fi
		done
	fi
	if [ "$status" -ne 0 ] && [ "$units_saved" -eq 1 ]; then
		if (( worker_enabled_by_deploy && !worker_was_enabled )); then
			systemctl disable "$WORKER_SERVICE_NAME" || true
		fi
		if (( aria2_changed )); then
			# Remove new enablement while systemd can still see the candidate unit.
			(( aria2_was_active )) || systemctl stop "$ARIA2_SERVICE_NAME" || true
			(( aria2_was_enabled )) || systemctl disable "$ARIA2_SERVICE_NAME" || true
			for index in "${!aria2_env_targets[@]}"; do
				cp -a -- "$rollback_dir/units/env-$index" "${aria2_env_targets[index]}"
			done
		fi
		for item in next.service worker.service workers.conf aria2.service; do
			case "$item" in
				next.service) target="$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service" ;;
				worker.service) target="$SYSTEMD_UNIT_DIR/$WORKER_SERVICE_NAME.service" ;;
				workers.conf) target="$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service.d/10-workers.conf" ;;
				aria2.service) target="$SYSTEMD_UNIT_DIR/$ARIA2_SERVICE_NAME.service" ;;
			esac
			if [[ $item == aria2.service ]] && (( !aria2_changed )); then continue; fi
			if [ -f "$rollback_dir/units/$item" ]; then cp -a "$rollback_dir/units/$item" "$target"; else rm -f "$target"; fi
		done
		[ ! -f "$rollback_dir/Caddyfile" ] || cp -a "$rollback_dir/Caddyfile" "$CADDY_FILE"
		systemctl daemon-reload || true
		if (( aria2_changed && aria2_was_active )); then systemctl restart "$ARIA2_SERVICE_NAME" || true; fi
	fi
	if [ "$status" -ne 0 ] && [ "$service_stopped" -eq 1 ]; then
		systemctl reset-failed "$SERVICE_NAME" "$SSH_SERVICE_NAME" 2>/dev/null || true
		systemctl start "$SERVICE_NAME" "$SSH_SERVICE_NAME" || true
		if [ "$worker_was_present" -eq 1 ] && [ "$worker_was_active" -eq 1 ]; then systemctl reset-failed "$WORKER_SERVICE_NAME" 2>/dev/null || true; systemctl start "$WORKER_SERVICE_NAME" || true; fi
		if [ -f "$rollback_dir/Caddyfile" ]; then systemctl reload caddy || true; fi
		echo "==> 已恢复运行产物；数据库迁移未自动逆转，必要时按备份流程恢复"
	fi
	[ -z "$stage_dir" ] || rm -rf -- "$stage_dir"
	release_deploy_lock
	exit "$status"
}
trap on_exit EXIT

cd "$APP_DIR"

echo "==> [1/8] 在独立目录准备候选版本（在线服务继续运行）"
stage_dir="$(mktemp -d "$(dirname "$APP_DIR")/.vcontrolhub-build.XXXXXX")"
# Include current working-tree edits, while excluding data and generated trees.
# Credentials are copied separately with private permissions.
tar -C "$APP_DIR" --exclude='./.git' --exclude='./node_modules*' --exclude='./.next*' \
	--exclude='./dist*' --exclude='./.env*' --exclude='./storage' --exclude='./uploads' \
	--exclude='./downloads' --exclude='./backups' --exclude='./logs' --exclude='./tmp' \
	--exclude='./coverage' --exclude='./test-results' --exclude='./playwright-report' -cf - . | tar -C "$stage_dir" -xf -
# Older installs lack secrets added since; generate them before the copy below.
source "$DEPLOY_SCRIPT_DIR/deploy/lib/runtime-secrets.sh"
source "$DEPLOY_SCRIPT_DIR/deploy/lib/listen-address.sh"
# shellcheck source=deploy/lib/caddy-grace-period.sh
source "$DEPLOY_SCRIPT_DIR/deploy/lib/caddy-grace-period.sh"
require_maintenance_path "$APP_DIR/.env.runtime"
require_maintenance_path "$APP_DIR/.env.local"
installed_setting() {
	local value
	value="$(listen_setting "$APP_DIR/.env.runtime" "$1")"
	printf '%s' "${value:-$(listen_setting "$APP_DIR/.env.local" "$1")}"
}
APP_USER="${APP_USER:-$(installed_setting APP_USER)}"
APP_USER="${APP_USER:-vcontrolhub}"
APP_SLUG="${APP_SLUG:-$(installed_setting APP_SLUG)}"
SERVICE_PREFIX="${SERVICE_PREFIX:-$(installed_setting SERVICE_PREFIX)}"
SERVICE_NAME="${SERVICE_NAME:-${SERVICE_PREFIX:-${APP_SLUG:-vcontrolhub}}-next}"
WORKER_SERVICE_NAME="${WORKER_SERVICE_NAME:-${SERVICE_NAME%-next}-worker}"
SSH_SERVICE_NAME="${SSH_SERVICE_NAME:-${SERVICE_NAME%-next}-ssh-ws}"
ARIA2_SERVICE_NAME="${ARIA2_SERVICE_NAME:-${SERVICE_NAME%-next}-aria2}"
ensure_runtime_secrets "$APP_DIR/.env.runtime"
for secret in .env .env.local .env.runtime .env.production; do
	require_maintenance_path "$APP_DIR/$secret"
	if [ -f "$APP_DIR/$secret" ]; then install -m 600 "$APP_DIR/$secret" "$stage_dir/$secret"; fi
done
chown -R "$APP_USER:$APP_USER" "$stage_dir"
chmod 700 "$stage_dir"
cd "$stage_dir"

echo "==> [2/8] 安装依赖、生成客户端并构建候选运行产物"
sudo -u "$APP_USER" env NODE_ENV=development bash -lc 'umask 022; npm ci'
sudo -u "$APP_USER" bash -lc 'umask 022; npx prisma generate'
sudo -u "$APP_USER" env VCONTROLHUB_ALLOW_BUILD=1 NODE_OPTIONS="--max-old-space-size=4096" bash -lc 'umask 022; npm run build'
sudo -u "$APP_USER" bash -lc 'set -e; umask 022; npm run build:runtime; npm run verify:deploy-assets'
for artifact in .next/BUILD_ID dist/server.js dist/worker.js dist/ssh-ws-proxy.js dist/upload-recovery-backup.js; do
	[ -f "$stage_dir/$artifact" ] || { echo "FAIL: 候选产物缺失: $artifact"; exit 1; }
done

echo "==> [3/8] 候选构建通过后应用迁移并同步角色权限"
preflight=0
sudo -u "$APP_USER" node deploy/check-upgrade-migrations.mjs --signal-pending-ddl || preflight=$?
if (( preflight == 75 )); then
	# Fail closed on unknown/transitional states. The offline upgrade path
	# manages stop/restart and rollback; never wait on DDL behind live writers.
	for unit in "$SERVICE_NAME.service" "$WORKER_SERVICE_NAME.service" "$SSH_SERVICE_NAME.service" "${SERVICE_NAME%-next}-backup.timer" "${SERVICE_NAME%-next}-backup.service"; do
		load=$(systemctl show -p LoadState --value "$unit") || [[ $load == not-found ]] || exit 1
		[[ $load != not-found ]] || continue
		state=$(systemctl show -p ActiveState --value "$unit") || exit 1
		case "$state" in inactive|failed) ;; *) echo "Pending migrations require offline cutover. Stop all writers (including $unit) or use deploy/upgrade.sh." >&2; exit 75;; esac
	done
elif (( preflight != 0 )); then
	exit "$preflight"
fi
# Migrations change the schema in place, and the rollback below restores only
# the running artifacts (see on_exit: "数据库迁移未自动逆转"). So when there is
# something to apply, a dump of the database as it is goes to the backup
# directory first, as pre-migrate-<UTC timestamp>.sql.gz. A failed dump stops
# the deployment before any migration runs. SKIP_PRE_MIGRATE_BACKUP=true opts
# out (for example right after a volume snapshot). The newest
# PRE_MIGRATE_BACKUP_KEEP (default 5) snapshots are kept, as in
# docker-entrypoint.sh: every deployment with a migration added one and none
# was ever removed, until the backup directory filled the disk.
if [ "${SKIP_PRE_MIGRATE_BACKUP:-false}" = "true" ]; then
	echo "WARN: SKIP_PRE_MIGRATE_BACKUP=true，跳过迁移前数据库快照"
else
	# Non-zero: unapplied migrations (or a ledger that cannot be read, which the
	# dump or the migration below then reports).
	migrate_status=0
	sudo -u "$APP_USER" npx prisma migrate status >/dev/null 2>&1 || migrate_status=$?
	if (( migrate_status != 0 )); then
		pre_migrate_dir="${BACKUP_DIR:-$(installed_setting BACKUP_DIR)}"
		pre_migrate_dir="${pre_migrate_dir:-$APP_DIR/backups}"
		pre_migrate_dump="$pre_migrate_dir/pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
		echo "    检测到待应用的迁移，先创建数据库快照: $pre_migrate_dump"
		[ -d "$pre_migrate_dir" ] || install -d -o "$APP_USER" -g "$APP_USER" -m 750 "$pre_migrate_dir"
		sudo -u "$APP_USER" env APP_DIR="$APP_DIR" BACKUP_DIR="$pre_migrate_dir" "$APP_DIR/deploy/backup.sh" "$pre_migrate_dump" || {
			echo "FAIL: 迁移前数据库快照失败，未应用任何迁移。请修复备份（磁盘空间、pg_dump 版本）后重试，或确认已有快照后使用 SKIP_PRE_MIGRATE_BACKUP=true 重新部署。" >&2
			exit 1
		}
		# Only after the new snapshot is written, and only this script's own
		# pre-migrate-*.sql.gz files: scheduled and pre-upgrade backups in the
		# same directory have their own retention.
		pre_migrate_keep="${PRE_MIGRATE_BACKUP_KEEP:-5}"
		case "$pre_migrate_keep" in ''|*[!0-9]*) pre_migrate_keep=5 ;; esac
		[ "$pre_migrate_keep" -ge 1 ] || pre_migrate_keep=1
		# Names are generated above (no whitespace or newlines); newest first by name,
		# which sorts by the UTC timestamp and does not depend on file times.
		# Housekeeping never stops a deployment: the snapshot it needs is already written.
		sudo -u "$APP_USER" find "$pre_migrate_dir" -maxdepth 1 -type f -name 'pre-migrate-*.sql.gz' -print | sort -r | tail -n +"$((pre_migrate_keep + 1))" | while IFS= read -r pre_migrate_old; do
			echo "    清理较早的迁移前快照: $pre_migrate_old"
			sudo -u "$APP_USER" rm -f -- "$pre_migrate_old" || echo "WARN: 无法删除较早的迁移前快照 $pre_migrate_old" >&2
		done || echo "WARN: 清理较早的迁移前快照失败，已保留全部快照: $pre_migrate_dir" >&2
	fi
fi
# The release migration the installers and the Docker entrypoint share: the
# preflight again under its database lock, migrate deploy, budget delivery
# ledger, role and permission seed, then the job detail backfill.
sudo -u "$APP_USER" node scripts/release-migrate.mjs --cost-ledger --seed
cd "$APP_DIR"
# Hash the canonical install path and service name: even names that sanitize
# identically have separate retention histories under the same parent.
ROLLBACK_INSTANCE="$(printf '%s\0%s' "$(pwd -P)" "$SERVICE_NAME" | sha256sum | cut -d' ' -f1)"
rollback_prefix="$(dirname "$APP_DIR")/.vcontrolhub-rollback-$ROLLBACK_INSTANCE"
rollback_dir="$(mktemp -d "$rollback_prefix.XXXXXX")"
chmod 700 "$rollback_dir"
mkdir "$rollback_dir/units"
# Snapshot the builder's output before privileged maintenance. A rename/chown
# leaves the builder's open descriptors and hard links pointing at live code.
# The reader has only the builder's privileges; the destination is private.
mkdir "$rollback_dir/candidate"
	sudo -u "$APP_USER" tar -C "$stage_dir" --exclude='.next/cache' -cf - -- .next dist node_modules |
	tar -C "$rollback_dir/candidate" --no-same-owner --no-same-permissions -xf -
for artifact in .next dist node_modules; do
	path="$rollback_dir/candidate/$artifact"
	[[ -d $path && ! -L $path ]] || { echo "FAIL: invalid candidate directory: $artifact"; exit 1; }
	chmod -R a+rX,go-w,a-s -- "$path"
done
# Published package links (for example node_modules/.bin) may only resolve
# within the captured release. Do not publish references back into scratch or
# into other installation files under the privileges of a later consumer.
python3 - "$rollback_dir/candidate" <<'PY'
import os, sys
root = sys.argv[1]
for base, dirs, files in os.walk(root):
    for name in dirs + files:
        path = os.path.join(base, name)
        if os.path.islink(path):
            if os.path.isabs(os.readlink(path)) or os.path.commonpath([root, os.path.realpath(path)]) != root:
                sys.exit("Invalid link outside the captured build")
PY
for artifact in .next/BUILD_ID dist/server.js dist/worker.js dist/ssh-ws-proxy.js dist/upload-recovery-backup.js; do
	[[ -f "$rollback_dir/candidate/$artifact" && ! -L "$rollback_dir/candidate/$artifact" ]] || { echo "FAIL: invalid candidate file: $artifact"; exit 1; }
done
mkdir -m 750 "$rollback_dir/candidate/.next/cache"
chown "$APP_USER:$APP_USER" "$rollback_dir/candidate/.next/cache"
NEXT_UNIT="$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service"
WORKER_UNIT="$SYSTEMD_UNIT_DIR/$WORKER_SERVICE_NAME.service"
[ -f "$NEXT_UNIT" ] || { echo "找不到 $NEXT_UNIT"; exit 1; }
cp -a "$NEXT_UNIT" "$rollback_dir/units/next.service"
if [ -f "$WORKER_UNIT" ]; then
	worker_was_present=1
	if systemctl is-active --quiet "$WORKER_SERVICE_NAME" 2>/dev/null; then worker_was_active=1; fi
	if systemctl is-enabled --quiet "$WORKER_SERVICE_NAME" 2>/dev/null; then worker_was_enabled=1; fi
	cp -a "$WORKER_UNIT" "$rollback_dir/units/worker.service"
fi
ARIA2_UNIT="$SYSTEMD_UNIT_DIR/$ARIA2_SERVICE_NAME.service"
if [ -f "$ARIA2_UNIT" ]; then cp -a "$ARIA2_UNIT" "$rollback_dir/units/aria2.service"; fi
if [ -f "$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service.d/10-workers.conf" ]; then cp -a "$SYSTEMD_UNIT_DIR/$SERVICE_NAME.service.d/10-workers.conf" "$rollback_dir/units/workers.conf"; fi
CADDY_FILE="${CADDY_FILE:-/etc/caddy/Caddyfile}"
[ ! -f "$CADDY_FILE" ] || cp -a "$CADDY_FILE" "$rollback_dir/Caddyfile"
units_saved=1

echo "==> [4/8] 安装独立 Worker unit，并关闭 Next 进程内 Worker"
NEXT_UNIT="$SYSTEMD_UNIT_DIR/${SERVICE_NAME}.service"
WORKER_UNIT="$SYSTEMD_UNIT_DIR/${WORKER_SERVICE_NAME}.service"
[ -f "$NEXT_UNIT" ] || { echo "  FAIL: 找不到 $NEXT_UNIT"; exit 1; }
if [ ! -f "$WORKER_UNIT" ]; then
cp "$NEXT_UNIT" "$WORKER_UNIT"
sed -i \
	-e 's/^Description=.*/Description=VControlHub background worker/' \
	-e '/^Environment=PORT=/d' \
	-e '/^Environment=VCONTROLHUB_WORKERS_DISABLED=/d' \
	-e 's|/dist/server\.js|/dist/worker.js|' \
	-e 's/SyslogIdentifier=vcontrolhub-next/SyslogIdentifier=vcontrolhub-worker/' \
	"$WORKER_UNIT"
fi
mkdir -p "$SYSTEMD_UNIT_DIR/${SERVICE_NAME}.service.d"
printf '[Service]\nEnvironment=VCONTROLHUB_WORKERS_DISABLED=true\n' \
	> "$SYSTEMD_UNIT_DIR/${SERVICE_NAME}.service.d/10-workers.conf"
chmod 0644 "$WORKER_UNIT" "$SYSTEMD_UNIT_DIR/${SERVICE_NAME}.service.d/10-workers.conf"
systemctl daemon-reload
if [ "$worker_was_present" -eq 0 ] || [ "$worker_was_enabled" -eq 1 ]; then
	systemctl enable "$WORKER_SERVICE_NAME"
	worker_enabled_by_deploy=1
fi

# The magnet/BT relay daemon gets its own confined unit (no private-network or
# metadata egress). Rendered from the maintainer's template with the values the
# installed next unit already carries, so an upgrade of an older host picks it
# up without re-running the installer. The flag tells the application never to
# spawn an unconfined aria2 of its own.
ARIA2_TEMPLATE="$DEPLOY_SCRIPT_DIR/deploy/systemd/vcontrolhub-aria2.service.example"
if [ -f "$ARIA2_TEMPLATE" ] && command -v aria2c >/dev/null 2>&1; then
	require_maintenance_path "$ARIA2_TEMPLATE"
	echo "==> [4b/8] 安装受限的 aria2 中继 unit（禁止访问内网与元数据地址）"
	unit_value() { sed -n "s|^$1=||p" "$NEXT_UNIT" | head -n1; }
	runtime_env_file="$(unit_value EnvironmentFile)"
	[ -n "$runtime_env_file" ] || runtime_env_file="$APP_DIR/.env.runtime"
	require_maintenance_path "$runtime_env_file"
	[[ ! -L $ARIA2_UNIT ]] || { echo "FAIL: refusing to replace linked unit $ARIA2_UNIT" >&2; exit 1; }
	systemctl is-active --quiet "$ARIA2_SERVICE_NAME" && aria2_was_active=1
	systemctl is-enabled --quiet "$ARIA2_SERVICE_NAME" && aria2_was_enabled=1
	aria2_changed=1
	systemd_path="$(sed -n 's|^Environment=PATH=||p' "$NEXT_UNIT" | head -n1)"
	[ -n "$systemd_path" ] || systemd_path="/usr/local/bin:/usr/bin:/bin"
	site_name="$(unit_value Description | sed 's/ Next\.js.*$//; s/ application.*$//')"
	[ -n "$site_name" ] || site_name="VControlHub"
	service_prefix="${SERVICE_NAME%-next}"
	# A custom ARIA2_RPC_DIR lies outside what the template lists; the confined daemon could not write there.
	aria2_rpc_dir="$(sed -n 's/^ARIA2_RPC_DIR=//p' "$runtime_env_file" 2>/dev/null | tail -n1 | tr -d "\"'")"
	aria2_data_paths=""
	case "$aria2_rpc_dir" in
		*'$'*|*[[:space:]]*|"") ;;
		"/var/lib/${APP_SLUG:-$service_prefix}/"*|"$APP_DIR/tmp/"*) ;;
		/*) aria2_data_paths=" -${aria2_rpc_dir%/}" ;;
	esac
	sed \
		-e "s|{{ARIA2_DATA_READ_WRITE_PATHS}}|$aria2_data_paths|g" \
		-e "s|{{SITE_NAME}}|$site_name|g" \
		-e "s|{{APP_DIR}}|$APP_DIR|g" \
		-e "s|{{RUNTIME_ENV_FILE}}|$runtime_env_file|g" \
		-e "s|{{SYSTEMD_PATH}}|$systemd_path|g" \
		-e "s|{{APP_USER}}|$APP_USER|g" \
		-e "s|{{APP_SLUG}}|${APP_SLUG:-$service_prefix}|g" \
		-e "s|{{SERVICE_PREFIX}}|$service_prefix|g" \
		"$ARIA2_TEMPLATE" > "$ARIA2_UNIT"
	chmod 0644 "$ARIA2_UNIT"
	for env_file in "$runtime_env_file" "$APP_DIR/.env.local"; do
		[ -f "$env_file" ] || continue
		# Skip only canonical assignments; dotenv and systemd must agree even
		# when an old file contains duplicates or an exported/quoted value.
		aria2_assignment='^[[:blank:]]*(export[[:blank:]]+)?ARIA2_MANAGED_EXTERNALLY[[:blank:]]*='
		if awk -v key="$aria2_assignment" '$0 ~ key { seen=1; if ($0 != "ARIA2_MANAGED_EXTERNALLY=1") stale=1 } END { exit !(seen && !stale) }' "$env_file"; then continue; fi
		cp -a -- "$env_file" "$rollback_dir/units/env-${#aria2_env_targets[@]}"
		aria2_env_targets+=("$env_file")
		if grep -Eq "$aria2_assignment" "$env_file"; then
			sed -Ei "s/${aria2_assignment}.*/ARIA2_MANAGED_EXTERNALLY=1/" "$env_file"
		else
			printf '\nARIA2_MANAGED_EXTERNALLY=1\n' >> "$env_file"
		fi
	done
	systemctl daemon-reload
	(( aria2_was_enabled )) || systemctl enable "$ARIA2_SERVICE_NAME"
	# Started in step 7, after the application units are stopped: an aria2c the
	# old build spawned itself lives in their cgroups and still holds the RPC
	# port until then; starting the unit here would fail to bind.
	aria2_unit_ready=1
fi

echo "==> [5/8] 检测并更新 Caddy /direct 反代（写入前后校验 + 备份轮转）"
CADDY_FILE="${CADDY_FILE:-/etc/caddy/Caddyfile}"
if [ -f "$CADDY_FILE" ]; then
	BACKUP="$rollback_dir/Caddyfile"
	NEW_FILE="${CADDY_FILE}.new.$$"
	upstream="$(next_upstream "$APP_DIR" "$APP_DIR/.env.runtime")"
	if ! caddyfile_with_direct "$BACKUP" "$upstream" > "$NEW_FILE"; then
		rm -f -- "$NEW_FILE"
		echo "FAIL: no unambiguous reverse_proxy for Next upstream $upstream; /direct was not installed in $CADDY_FILE" >&2
		exit 1
	fi
	if ! cmp -s "$BACKUP" "$NEW_FILE"; then
		# 多版本 backup 轮转 (保留最近 5 个 .bak.TS, 删旧的)
		# 命名格式: Caddyfile.bak.YYYYMMDDHHMMSS (跟旧 deploy.sh 兼容)
		BACKUP="${CADDY_FILE}.bak.$(date +%Y%m%d%H%M%S)"
		cp "$CADDY_FILE" "$BACKUP"
		# 轮转: 只留最近 5 个 .bak.* 备份
		ls -1t "${CADDY_FILE}".bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f
		# validate-before-replace: 失败时 .new 不覆盖, 立即回滚到 backup
		if caddy validate --config "$NEW_FILE" --adapter caddyfile >/dev/null 2>&1; then
			mv "$NEW_FILE" "$CADDY_FILE"
			echo "  注入 /direct 反代段 (backup: $BACKUP, 验证通过后原子替换)"
		else
			validate_exit=$?
			echo "  FAIL: caddy validate 退出码 $validate_exit, 保留 backup: $BACKUP"
			echo "  详细: caddy validate --config $NEW_FILE --adapter caddyfile"
			caddy validate --config "$NEW_FILE" --adapter caddyfile 2>&1 | head -20
			rm -f "$NEW_FILE"
			exit 1
		fi
	else
		rm -f -- "$NEW_FILE"
		echo "  /direct 反代已存在, 跳过"
	fi
	# Older installs have no grace_period: a stuck connection then held the
	# reload below forever (see deploy/lib/caddy-grace-period.sh).
	if ! caddyfile_has_grace_period "$CADDY_FILE"; then
		BACKUP="${CADDY_FILE}.bak.$(date +%Y%m%d%H%M%S)"
		cp "$CADDY_FILE" "$BACKUP"
		ls -1t "${CADDY_FILE}".bak.* 2>/dev/null | tail -n +6 | xargs -r rm -f
		NEW_FILE="${CADDY_FILE}.new.$$"
		caddyfile_with_grace_period "$BACKUP" > "$NEW_FILE"
		if caddy validate --config "$NEW_FILE" --adapter caddyfile >/dev/null 2>&1; then
			mv "$NEW_FILE" "$CADDY_FILE"
			echo "  加入 grace_period ${CADDY_GRACE_PERIOD}（重载最多等这么久，backup: $BACKUP）"
		else
			rm -f "$NEW_FILE"
			echo "  WARNING: 加入 grace_period 后 caddy validate 未通过，保持原配置"
		fi
	fi
	# Final validation prevents a concurrent edit from reaching the later restart.
	if caddy validate --config "$CADDY_FILE" --adapter caddyfile >/dev/null 2>&1; then
		echo "  caddy validate OK（将在服务启动阶段统一 restart）"
	else
		validate_exit=$?
		echo "  FAIL: caddy validate 退出码 $validate_exit, 恢复最新 backup"
		latest_backup=$(ls -1t "${CADDY_FILE}".bak.* 2>/dev/null | head -1)
		if [ -n "$latest_backup" ]; then
			cp "$latest_backup" "$CADDY_FILE"
			echo "  已恢复 $latest_backup"
		fi
		exit 1
	fi
else
	echo "  跳过 ($CADDY_FILE 不存在)"
fi

echo "==> [6/8] 验证 vcontrolhub-direct.service 的 loopback 绑定（如已安装）"
if systemctl list-unit-files vcontrolhub-direct.service >/dev/null 2>&1; then
	if ! systemctl show vcontrolhub-direct.service -p Environment 2>/dev/null | grep -q DIRECT_BIND; then
		echo "  WARNING: vcontrolhub-direct.service 未显式声明 DIRECT_BIND. 建议在 /etc/vcontrolhub-direct.env 加 DIRECT_BIND=127.0.0.1 然后 systemctl restart vcontrolhub-direct.service"
	else
		echo "  DIRECT_BIND 已声明"
	fi
else
	echo "  跳过 (服务未安装)"
fi

echo "==> [7/8] 短暂停止服务，切换完整运行产物"
service_stopped=1
systemctl stop "$SERVICE_NAME" "$WORKER_SERVICE_NAME" "$SSH_SERVICE_NAME"
artifacts_promoted=1
for artifact in .next dist node_modules; do
	if [[ -e "$APP_DIR/$artifact" || -L "$APP_DIR/$artifact" ]]; then mv -T "$APP_DIR/$artifact" "$rollback_dir/$artifact"; fi
	mv -T "$rollback_dir/candidate/$artifact" "$APP_DIR/$artifact"
done
# The published trees are now independent of the builder's open descriptors.
if [ "$(id -u)" -eq 0 ]; then
	chown -R root:root "$APP_DIR/dist" "$APP_DIR/node_modules"
fi
systemctl reset-failed "$SERVICE_NAME" "$WORKER_SERVICE_NAME" "$SSH_SERVICE_NAME" 2>/dev/null || true
if [ "$aria2_unit_ready" -eq 1 ]; then
	systemctl reset-failed "$ARIA2_SERVICE_NAME" 2>/dev/null || true
	systemctl restart "$ARIA2_SERVICE_NAME" || echo "  WARNING: $ARIA2_SERVICE_NAME 未能启动，磁力/BT 中继在它恢复前不可用：journalctl -u $ARIA2_SERVICE_NAME"
fi
systemctl start "$SERVICE_NAME" "$WORKER_SERVICE_NAME" "$SSH_SERVICE_NAME"
# Bounded even where grace_period could not be added: a reload stuck behind
# a dead connection is replaced by a restart instead of failing the deploy.
if [ -f "$CADDY_FILE" ]; then timeout 120 systemctl reload caddy || systemctl restart caddy; fi

echo "==> [8/8] 验证服务及 SSH 协议，再执行 smoke test"
for svc in "$SERVICE_NAME" "$WORKER_SERVICE_NAME" "$SSH_SERVICE_NAME"; do
	if ! systemctl is-active --quiet "$svc"; then echo "FAIL: $svc 未 active"; exit 1; fi
done
if [ -f "$ARIA2_UNIT" ] && ! systemctl is-active --quiet "$ARIA2_SERVICE_NAME"; then
	echo "  WARNING: $ARIA2_SERVICE_NAME 未 active，磁力/BT 中继不可用（不影响本次部署）"
fi
# Run the gateway probe with least privilege (as APP_USER when deployed by root)
# and run smoke-test from the trusted APP_DIR rather than the APP_USER-writable stage dir.
if [ -f "$APP_DIR/.env.runtime" ]; then probe_env="$APP_DIR/.env.runtime"; else probe_env="$APP_DIR/.env.local"; fi
(
	probe_user="$APP_USER"
	set -a
	load_install_settings "$probe_env"
	APP_USER="$probe_user"
	[ -n "${SSH_WS_PORT:-}" ] || SSH_WS_PORT="$(listen_setting "$APP_DIR/.env.local" SSH_WS_PORT)"
	[ -n "${SSH_WS_HOST:-}" ] || SSH_WS_HOST="$(listen_setting "$APP_DIR/.env.local" SSH_WS_HOST)"
	set +a
	if [ "$(id -u)" -eq 0 ] && [ "$APP_USER" != "root" ]; then
		runuser -u "$APP_USER" -- env \
			SSH_WS_HOST="${SSH_WS_HOST:-}" \
			SSH_WS_PORT="${SSH_WS_PORT:-}" \
			SSH_WS_ALLOWED_ORIGINS="${SSH_WS_ALLOWED_ORIGINS:-}" \
			NODE_ENV="${NODE_ENV:-production}" \
			node "$APP_DIR/scripts/check-ssh-gateway.mjs"
	else
		node "$APP_DIR/scripts/check-ssh-gateway.mjs"
	fi
)
smoke_script="$APP_DIR/deploy/smoke-test.sh"
[ -f "$smoke_script" ] || { echo "FAIL: smoke test 缺失"; exit 1; }
if [ "$(id -u)" -eq 0 ]; then
	require_maintenance_path "$smoke_script"
	require_maintenance_path "$APP_DIR/deploy/lib/listen-address.sh"
fi
SERVICE_PREFIX="${SERVICE_NAME%-next}" APP_DIR="$APP_DIR" APP_USER="$APP_USER" bash "$smoke_script"
service_stopped=0
echo "==> 运行产物回滚目录: $rollback_dir"
# 每个回滚目录都是一整套 .next/dist/node_modules（几百 MB 到 1 GB），只保留最近 2 个。
while IFS= read -r -d '' old_rollback; do
	rm -rf -- "$old_rollback" && echo "==> [cleanup] 已删除旧回滚目录 $old_rollback"
done < <(find "$(dirname "$APP_DIR")" -maxdepth 1 -type d -name ".vcontrolhub-rollback-$ROLLBACK_INSTANCE.??????" -printf '%T@ %p\0' | sort -zrn | tail -z -n +3 | cut -z -d' ' -f2-)

echo "==> 部署完成"
