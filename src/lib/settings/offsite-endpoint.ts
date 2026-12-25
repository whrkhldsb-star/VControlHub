// Browser-safe: the settings form checks an endpoint with the rule the save and the S3 client use.
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";

function normalizedHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isBlockedS3EndpointHost(hostname: string): boolean {
  const h = normalizedHostname(hostname);
  if (!h || h === "localhost" || h.endsWith(".localhost")) return true;
  // A name is checked again after DNS resolution (pinned fetch); a URL's host has a colon only as an IPv6 literal.
  return isBlockedIpAddress(h, { allowPrivate: true, allowLoopback: false });
}

/** What keeps an endpoint from being used, or null. A query or fragment is dropped by {@link normalizeOffsiteEndpoint} and refused by the save. */
export type OffsiteEndpointProblem = "notUrl" | "credentials" | "blockedHost" | "query";

export function offsiteEndpointProblem(endpoint: string): OffsiteEndpointProblem | null {
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim().replace(/\/+$/, ""));
  } catch {
    return "notUrl";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "notUrl";
  if (parsed.username || parsed.password) return "credentials";
  if (isBlockedS3EndpointHost(parsed.hostname)) return "blockedHost";
  return parsed.search || parsed.hash ? "query" : null;
}

export function normalizeOffsiteEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("endpoint is required");
  const problem = offsiteEndpointProblem(trimmed);
  if (problem === "notUrl") throw new Error("endpoint must be a valid HTTP(S) URL");
  if (problem && problem !== "query") {
    throw new Error("endpoint must be a safe HTTP(S) URL without credentials or loopback/metadata addresses");
  }
  const parsed = new URL(trimmed);
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/+$/, "");
}
