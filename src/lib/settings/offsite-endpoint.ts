import { isIP } from "node:net";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";

function normalizedHostname(hostname: string): string {
	return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isBlockedS3EndpointHost(hostname: string): boolean {
	const h = normalizedHostname(hostname);
	if (!h || h === "localhost" || h.endsWith(".localhost")) return true;
	return isIP(h) !== 0 && isBlockedIpAddress(h, { allowPrivate: true, allowLoopback: false });
}

export function normalizeOffsiteEndpoint(endpoint: string): string {
	const trimmed = endpoint.trim().replace(/\/+$/, "");
	if (!trimmed) throw new Error("endpoint is required");
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("endpoint must be a valid HTTP(S) URL");
	}
	if (
		(parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
		parsed.username ||
		parsed.password ||
		isBlockedS3EndpointHost(parsed.hostname)
	) {
		throw new Error("endpoint must be a safe HTTP(S) URL without credentials or loopback/metadata addresses");
	}
	parsed.hash = "";
	parsed.search = "";
	return parsed.toString().replace(/\/+$/, "");
}
