# shellcheck shell=bash
# A secret newer releases need that installations from before it never received. install.sh creates it for a new
# installation; an upgrade adds it to the environment file and to the runtime file the services read, with one value
# for both. An existing value is never replaced: the target gateways already hold it.
ensure_runtime_secrets() {
	local file value="" missing=()
	for file in "$@"; do
		[[ -f ${file} ]] || continue
		if [[ -n "$(listen_setting "${file}" STORAGE_DIRECT_ACCESS_SECRET)" ]]; then
			[[ -n ${value} ]] || value="$(listen_setting "${file}" STORAGE_DIRECT_ACCESS_SECRET)"
		else
			missing+=("${file}")
		fi
	done
	(( ${#missing[@]} )) || return 0
	# Without it, target direct connections ("目标直连") cannot be enabled.
	if [[ -z ${value} ]]; then
		value="$(openssl rand -hex 24)"
		(( ${#value} == 48 )) || fail "Could not generate STORAGE_DIRECT_ACCESS_SECRET"
	fi
	for file in "${missing[@]}"; do
		[[ -z "$(listen_setting "${file}" STORAGE_DIRECT_ACCESS_SECRET)" ]] || continue # named twice
		if [[ -s ${file} && -n "$(tail -c 1 "${file}")" ]]; then printf '\n' >> "${file}"; fi
		printf 'STORAGE_DIRECT_ACCESS_SECRET="%s"\n' "${value}" >> "${file}"
		log "Added the STORAGE_DIRECT_ACCESS_SECRET this release needs to ${file}"
	done
}
