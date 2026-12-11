/** Rules shared by the browser form and the persistence schemas. No validation-library dependency. */
export const FULL_AUTO_TTL_MINUTES = { min: 5, max: 10_080, default: 240 } as const;
export function validFullAutoTtl(value: string) {
	const text = value.trim(), n = Number(text);
	return /^\d+$/.test(text) && n >= FULL_AUTO_TTL_MINUTES.min && n <= FULL_AUTO_TTL_MINUTES.max;
}

export function isSettingsEmail(value: string): boolean {
	if (/[\r\n\u2028\u2029]/.test(value)) return false;
	const at = value.indexOf("@", 1);
	return at !== -1 && value.lastIndexOf(".", value.length - 2) > at + 1;
}

export function isPlatformLogoUrl(value: string) {
	if (!value) return true;
	if (value.includes("\\") || /[\r\n\t]/.test(value)) return false;
	if (value.startsWith("/")) return !value.startsWith("//");
	try {
		const url = new URL(value);
		return /^https?:\/\//i.test(value) && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
	} catch { return false; }
}

const SENSITIVE_KEYS = new Set(["smtp.pass", "telegram.botToken", "offsite.accessKeyId", "offsite.secretAccessKey", "security.turnstileSecretKey", "offsite.access-key-id"]);
export function isSensitiveKey(key: string): boolean {
	if (SENSITIVE_KEYS.has(key)) return true;
	const leaf = key.slice(key.lastIndexOf(".") + 1);
	return /^(pass|password|secret|token|apiKey|privateKey|accessKey|secretKey)$/i.test(leaf) || /-(?:secret|key|token|password)$/i.test(leaf);
}
export const MASKED_VALUE = "***";
