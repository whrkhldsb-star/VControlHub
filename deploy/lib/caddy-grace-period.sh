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

# Prefer the configured upstream over legacy loopback defaults even when a
# different site appears first. Refuse ambiguous matches instead of editing it.
caddyfile_with_direct() {
	awk -v upstream="$2" -v localhost="localhost:${2##*:}" '
		FNR == NR {
			if ($1 != "reverse_proxy") next
			rank = $2 == upstream ? 3 : $2 == localhost ? 2 : $2 == "127.0.0.1:3000" ? 1 : 0
			if (rank > best) { best=rank; line=FNR; count=1 } else if (rank == best) count++
			next
		}
		FNR == line && count == 1 {
			print "\t# TR-002: Direct Gateway"
			print "\treverse_proxy /direct 127.0.0.1:31888"
			print "\treverse_proxy /direct/* 127.0.0.1:31888"
			emitted=1
		}
		{ print }
		END { exit !emitted }
	' "$1" "$1"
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
