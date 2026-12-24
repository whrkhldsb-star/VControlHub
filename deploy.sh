#!/usr/bin/env bash
# compat(remove by 2027-06-30): the hot deploy is deploy/upgrade.sh now. This hands it the source tree it stands in,
# as it is and without fetching, with the same environment; the deployment lock and the exit codes are the upgrade's.
exec env SKIP_PULL=1 bash "$(dirname "${BASH_SOURCE[0]}")/deploy/upgrade.sh" "$@"
