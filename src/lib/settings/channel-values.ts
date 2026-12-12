export function isTruthySetting(value: string | undefined) {
	return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

export function parseChannelTargets(value: string | undefined | null): string[] {
	return String(value ?? "")
		.split(/[\n,;，；]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}
