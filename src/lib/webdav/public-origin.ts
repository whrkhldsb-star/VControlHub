/**
 * The origin WebDAV clients are told to mount (S3-P2-10).
 *
 * The setup page used to read it from `x-forwarded-proto` alone and fall back
 * to http: behind a proxy that does not send the header (a tunnel, a load
 * balancer that only sets `Forwarded`), an HTTPS installation showed an
 * `http://` address that clients then refused or sent their token to in
 * clear. The configured public URL is the address of the installation and
 * wins; without one the scheme is read from every header a proxy may set, and
 * a public host name that says nothing is taken to be HTTPS.
 */

type HeaderReader = { get(name: string): string | null };

export type WebDavPublicOrigin = {
  origin: string;
  /** "configured": the installation's public URL. "request": worked out from this request's headers. */
  source: "configured" | "request";
};

function first(value: string | null) {
  return value?.split(",")[0]?.trim() ?? "";
}

/** Loopback, private and link-local addresses, and names without a dot: a development or LAN address. */
export function isLocalNetworkHost(host: string) {
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  const ipv6 = name.includes(":");
  if (!name || name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || (!name.includes(".") && !ipv6)) return true;
  if (ipv6) return name === "::1" || name.startsWith("fe80:") || name.startsWith("fc") || name.startsWith("fd");
  const octets = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name);
  if (!octets) return false;
  const a = Number(octets[1]);
  const b = Number(octets[2]);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** The scheme a proxy reports for the client's connection, or null when no header says. */
export function forwardedScheme(headers: HeaderReader): "https" | "http" | null {
  const proto = first(headers.get("x-forwarded-proto")).toLowerCase();
  if (proto === "https" || proto === "http") return proto;
  const forwarded = /(?:^|[;,\s])proto=("?)(https?)\1/i.exec(headers.get("forwarded") ?? "");
  if (forwarded) return forwarded[2]!.toLowerCase() as "https" | "http";
  if (first(headers.get("x-forwarded-ssl")).toLowerCase() === "on" || first(headers.get("front-end-https")).toLowerCase() === "on") return "https";
  if (first(headers.get("x-forwarded-port")) === "443") return "https";
  if (/"scheme"\s*:\s*"https"/i.test(headers.get("cf-visitor") ?? "")) return "https";
  return null;
}

export function resolveWebDavPublicOrigin(input: { baseUrl?: string | null; headers: HeaderReader }): WebDavPublicOrigin {
  if (input.baseUrl) {
    try {
      const url = new URL(input.baseUrl);
      if (url.protocol === "https:" || url.protocol === "http:") return { origin: url.origin, source: "configured" };
    } catch {
      // An unusable setting is not an address: go by the request.
    }
  }
  const host = first(input.headers.get("x-forwarded-host")) || first(input.headers.get("host"));
  if (!host) return { origin: "", source: "request" };
  const scheme = forwardedScheme(input.headers) ?? (isLocalNetworkHost(host) ? "http" : "https");
  return { origin: `${scheme}://${host}`, source: "request" };
}
