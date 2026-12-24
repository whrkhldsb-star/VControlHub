#!/usr/bin/env bash
# compat(remove by 2027-06-30): scripts/backup.mjs under its former name, for a
# cron entry that calls it.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/backup.mjs" --database "$@"
