#!/usr/bin/env bash
# compat(remove by 2027-06-30): scripts/backup.mjs under its former name, for a
# cron entry that calls it, with the output directory it had there.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/${APP_NAME:-${APP_SLUG:-app}}}"
export APP_DIR BACKUP_DIR
exec node "${SCRIPT_DIR}/../scripts/backup.mjs" "$@"
