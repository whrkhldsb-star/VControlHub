# shellcheck shell=bash
# Caddy waits for open connections to finish before a reload (or stop)
# completes, and without grace_period it waits forever. A WebSocket whose
# browser stopped reading (a desktop stream with 4 MB unsent to Cloudflare)
# never finishes: `systemctl reload caddy` then hung until systemd gave up,
# and the deploy rolled back (2026-10-26). Bounded, Caddy closes what is left.
CADDY_GRACE_PERIOD="${CADDY_GRACE_PERIOD:-10s}"

caddyfile_has_grace_period() {
	grep -Eq '^[[:space:]]*grace_period[[:space:]]' "$1"
}

# Match a single catch-all proxy in a site or shared route snippet. Track
# standalone Caddy block delimiters, not braces inside placeholders like {uri}.
# Refuse conditional/nested upstreams rather than installing a route in a
# different scope. Never use another port to guess which site to edit.
caddyfile_with_direct() {
	local upstream=$2 host=${2%:*} localhost=''
	if [[ $host == localhost || $host == '[::1]' || $host =~ ^127(\.[0-9]{1,3}){3}$ ]]; then
		localhost="localhost:${upstream##*:}"
	fi
	awk -v upstream="$upstream" -v localhost="$localhost" '
		{
			lines[NR]=$0
			sub(/(^|[[:space:]])#.*/, ""); sub(/[[:space:]]+$/, "")
			# A heredoc may contain arbitrary text resembling sites or directives.
			if ($0 ~ /(^|[[:space:]])<<[^[:space:]]+/) invalid=1
			if ($1 == "}") { if (--depth < 0 || NF != 1) invalid=1; next }
			if ($1 == "reverse_proxy" && ($2 == upstream || (localhost && $2 == localhost))) {
				if (depth != 1 || !site || (NF != 2 && !(NF == 3 && $3 == "{"))) invalid=1
				count++; target=site; proxy=NR; matched[site]=1
			}
			if ($1 == "reverse_proxy" && ($2 == "/direct" || $2 == "/direct/*") && NF >= 3) {
				if (depth != 1) conditional[site]=1
				if ($2 == "/direct") exact[site]++
				if ($2 == "/direct/*") subtree[site]++
			}
			if ($NF == "{") { if (depth++ == 0) site=(NF > 1 ? NR : 0) }
		}
		END {
			if (invalid || depth || count == 0) exit 1
			all_routed=1
			for (s in matched) {
				if (conditional[s] || exact[s] != 1 || subtree[s] != 1) all_routed=0
			}
			if (all_routed) {
				for (i=1; i<=NR; i++) print lines[i]
				exit 0
			}
			if (count != 1 || conditional[target] || exact[target] > 1 || subtree[target] > 1) exit 1
			for (i=1; i<=NR; i++) {
				if (i == proxy) {
					match(lines[i], /^[[:space:]]*/); indent=substr(lines[i], 1, RLENGTH)
					if (!exact[target]) print indent "reverse_proxy /direct 127.0.0.1:31888"
					if (!subtree[target]) print indent "reverse_proxy /direct/* 127.0.0.1:31888"
				}
				print lines[i]
			}
		}
	' "$1"
}

# Prints the Caddyfile with grace_period in its global options block,
# adding the block when the file has none (it must come first).
caddyfile_with_grace_period() {
	awk -v gp="$CADDY_GRACE_PERIOD" '
		!done && /^[[:space:]]*(#.*)?$/ { print; next }
		!done && /^[[:space:]]*\{[[:space:]]*$/ { print; print "\tgrace_period " gp; done = 1; next }
		!done { print "{"; print "\tgrace_period " gp; print "}"; print ""; done = 1 }
		{ print }
		END { if (!done) { print "{"; print "\tgrace_period " gp; print "}" } }
	' "$1"
}
