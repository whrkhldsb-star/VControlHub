#!/usr/bin/env bash
# Looks for published security problems in the production packages and in the native Agent, its standard library included,
# and keeps one GitHub issue about them: opened or updated while there are any, closed once there are none. Such a problem
# is no fault of the commit it is found on, so it fails no run. Needs GH_TOKEN with "issues: write".
set -euo pipefail
cd "$(dirname "$0")/.."

title="Known vulnerabilities in the packages or the native Agent"
report="$(mktemp)"
unanswered="" # who could not be asked: an open issue is not closed then

# An answer without the counts is a registry that did not answer: nothing is concluded from it.
audit="$(npm audit --omit=dev --json 2>/dev/null || true)"
node -e '
  const audit = JSON.parse(process.argv[1] || "{}");
  if (!audit.metadata) { console.error("::warning::npm audit gave no answer"); process.exit(1); }
  const found = Object.values(audit.vulnerabilities).filter((one) => one.severity !== "info" && one.severity !== "low");
  if (found.length) console.log("### Production packages\n" + found.map((one) => `- **${one.name}** ${one.range}: ${one.severity}` + one.via.filter((via) => via.url).map((via) => `\n  - [${via.title}](${via.url})`).join("")).join("\n") + "\n");
' "$audit" >> "$report" || unanswered="npm audit"

go install golang.org/x/vuln/cmd/govulncheck@v1.11.0
for os in linux windows; do
  status=0
  found="$(cd agent-files && GOOS="$os" "$(go env GOPATH)/bin/govulncheck" ./... 2>&1)" || status=$?
  case "$status" in
    0) ;;
    3) printf '### Native Agent on %s\nRaise `toolchain` in `agent-files/go.mod` (or the module named), release, and pin the new Agent (`scripts/pin-native-agent-release.mjs`).\n```\n%s\n```\n' "$os" "$(grep -E '^Vulnerability|^    [A-Z]|Found in|Fixed in' <<< "$found" | head -60)" >> "$report" ;;
    *) unanswered="govulncheck"; echo "::warning::govulncheck for $os ended with $status: $(tail -1 <<< "$found")" ;;
  esac
done

open="$(gh issue list --state open --search "in:title \"$title\"" --json number --jq '.[0].number // empty')"
if [ -s "$report" ]; then
  cat "$report"
  if [ -n "$open" ]; then gh issue edit "$open" --body-file "$report"; else gh issue create --title "$title" --body-file "$report"; fi
elif [ -n "$unanswered" ]; then
  echo "Nothing is concluded: $unanswered did not answer."
else
  echo "No known vulnerabilities."
  [ -z "$open" ] || gh issue close "$open" --comment "None are known any more."
fi
