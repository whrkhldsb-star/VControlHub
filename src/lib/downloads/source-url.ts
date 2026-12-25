import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import os from "node:os";

import { isMagnetLink } from "@/lib/downloads/helpers";
import { t } from "@/lib/i18n/service-translations";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { downloadSourcePort, isBadDownloadPort } from "./source-port";

const DEFAULT_BLOCKED_HOSTNAME_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".home",
  ".test",
  ".invalid",
];

type ValidateDownloadSourceUrlOptions = {
  blockedHostnameSuffixes?: string[];
  reason?: (code: string, params?: Record<string, string>) => string;
};

export type DownloadSourceUrlValidationResult =
  | { ok: true; resolution?: DownloadSourceResolution; /** The link as it should be stored, when it was cleaned (a magnet's trackers). */ url?: string }
  | { ok: false; reason: string };

/** Protocols a BitTorrent tracker is reached over. */
const MAGNET_TRACKER_PROTOCOLS = new Set(["http:", "https:", "udp:", "ws:", "wss:"]);

function trackerAllowed(value: string, blockedSuffixes: string[]): boolean {
  let tracker: URL;
  try {
    tracker = new URL(value);
  } catch {
    return false;
  }
  if (!MAGNET_TRACKER_PROTOCOLS.has(tracker.protocol) || tracker.username || tracker.password) return false;
  const hostname = tracker.hostname.toLowerCase();
  if (!hostname || hostnameMatchesBlockedSuffix(hostname, blockedSuffixes)) return false;
  const ipLiteral = hostname.replace(/^\[(.*)\]$/u, "$1");
  return !(isIP(ipLiteral) && isBlockedIpAddress(ipLiteral));
}

const ALLOWED_MAGNET_KEYS = new Set(["xt", "dn", "xl", "tr"]);

/**
 * A magnet link's `tr=` entries are addresses aria2 announces to with a GET or a UDP packet. Those naming the hub's
 * own network, a local name or a non-tracker scheme are dropped; web-seed / source-fetch keys (`ws`, `xs`, `as`) and
 * unknown parameters are also stripped so aria2 cannot be steered to internal HTTP endpoints. Allowed entries (`xt`,
 * `dn`, `xl`, and validated `tr`) are kept byte for byte. Returns the link to store and how many parameters were dropped.
 */
export function sanitizeMagnetLink(value: string, options: ValidateDownloadSourceUrlOptions = {}): { url: string; droppedTrackers: number } {
  const blockedSuffixes = options.blockedHostnameSuffixes ?? DEFAULT_BLOCKED_HOSTNAME_SUFFIXES;
  const query = value.slice("magnet:?".length);
  const kept: string[] = [];
  let droppedTrackers = 0;
  for (const segment of query.split("&")) {
    if (!segment) continue;
    const [rawKey = "", ...rest] = segment.split("=");
    const key = (rawKey.split(".")[0] ?? "").toLowerCase();
    if (!ALLOWED_MAGNET_KEYS.has(key)) {
      droppedTrackers += 1;
      continue;
    }
    if (key !== "tr") { kept.push(segment); continue; }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest.join("=").replace(/\+/g, "%20"));
    } catch {
      droppedTrackers += 1;
      continue;
    }
    if (trackerAllowed(decoded, blockedSuffixes)) kept.push(segment);
    else droppedTrackers += 1;
  }
  return { url: `magnet:?${kept.join("&")}`, droppedTrackers };
}

export type DownloadSourceResolution = {
  hostname: string;
  address: string;
  /** The port the link connects to, pinned with the address (curl `--resolve host:port:address`). */
  port: number;
};

/** Whether an address is one of the platform host's own network interfaces. */
function isOwnAddress(address: string): boolean {
  return Object.values(os.networkInterfaces()).some((entries) => entries?.some((entry) => entry.address === address));
}

const unmapped = (address: string) => address.toLowerCase().replace(/^::ffff:/u, "");

/**
 * Whether a link with a port leads to the server that would fetch it: by the server's host name, or by an address
 * the link resolved to that the server's host is or resolves to. That server reaches its own public address over
 * its loopback, past a firewall that only guards what comes from outside, and the response would be kept as a file
 * readable by whoever started the download. A link without a port reaches its ordinary web server, as it would from
 * anywhere.
 */
export async function linkReachesServerItself(
  url: string,
  resolution: DownloadSourceResolution | undefined,
  serverHost: string | null | undefined,
): Promise<boolean> {
  if (!resolution || !serverHost || !new URL(url).port) return false;
  const host = serverHost.trim().toLowerCase().replace(/^\[(.*)\]$/u, "$1");
  if (host === resolution.hostname) return true;
  const own = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((entry) => entry.address);
  return own.some((address) => unmapped(address) === unmapped(resolution.address));
}

function hostnameMatchesBlockedSuffix(hostname: string, suffixes: string[]): boolean {
  const lower = hostname.toLowerCase();
  return suffixes.some((suffix) => {
    const normalized = suffix.toLowerCase().startsWith(".") ? suffix.toLowerCase() : `.${suffix.toLowerCase()}`;
    return lower === normalized.slice(1) || lower.endsWith(normalized);
  });
}

export function validateDownloadSourceUrl(
  rawUrl: string,
  options: ValidateDownloadSourceUrlOptions = {},
): DownloadSourceUrlValidationResult {
  const syntax = validateDownloadSourceUrlSyntax(rawUrl, options);
  return syntax.ok ? { ok: true } : { ok: false, reason: syntax.reason };
}

type DownloadSourceUrlSyntaxResult =
  | { ok: false; reason: string }
  | { ok: true; url: URL; magnet: boolean };

function validateDownloadSourceUrlSyntax(
  rawUrl: string,
  options: ValidateDownloadSourceUrlOptions = {},
): DownloadSourceUrlSyntaxResult {
  const describe = options.reason ?? t;
  const value = (rawUrl ?? "").trim();
  if (!value) return { ok: false, reason: describe("apiDownloads.source.empty") };
  if (value.length > 4096) return { ok: false, reason: describe("apiDownloads.source.tooLong") };
  if (isMagnetLink(value)) return { ok: true, url: new URL("http://magnet.invalid"), magnet: true };

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: describe("apiDownloads.source.invalid") };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: describe("apiDownloads.source.unsupportedScheme") };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: describe("apiDownloads.source.noCredentials") };
  }

  // Private and reserved addresses are refused by address below and the resolved one is pinned; a port only has to be
  // one an ordinary web server listens on, not another protocol's.
  if (parsed.port && isBadDownloadPort(Number(parsed.port))) {
    return { ok: false, reason: describe("apiDownloads.source.badPort", { port: parsed.port }) };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return { ok: false, reason: describe("apiDownloads.source.noHost") };
  // URL.hostname keeps the brackets on an IPv6 literal ("[::1]"), and isIP()
  // returns 0 for a bracketed form — strip them so every IP literal (incl.
  // IPv4-mapped/compatible forms) is vetted by the shared isBlockedIpAddress.
  const ipLiteral = hostname.replace(/^\[(.*)\]$/u, "$1");

  const blockedSuffixes = options.blockedHostnameSuffixes ?? DEFAULT_BLOCKED_HOSTNAME_SUFFIXES;
  if (hostnameMatchesBlockedSuffix(hostname, blockedSuffixes)) {
    return { ok: false, reason: describe("apiDownloads.source.internalDomain") };
  }

  if (isIP(ipLiteral) && isBlockedIpAddress(ipLiteral)) {
    return { ok: false, reason: describe("apiDownloads.source.privateAddress") };
  }

  return { ok: true, url: parsed, magnet: false };
}

export async function assertDownloadSourceUrlSafe(
  rawUrl: string,
  options: ValidateDownloadSourceUrlOptions = {},
): Promise<DownloadSourceUrlValidationResult> {
  const syntax = validateDownloadSourceUrlSyntax(rawUrl, options);
  const describe = options.reason ?? t;
  if (!syntax.ok) return { ok: false, reason: syntax.reason };
  if (syntax.magnet) return { ok: true, url: sanitizeMagnetLink(rawUrl.trim(), options).url };

  const hostname = syntax.url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  try {
    const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0 || addresses.some((entry) => isBlockedIpAddress(entry.address))) {
      return { ok: false, reason: describe("apiDownloads.source.dnsPrivate") };
    }
    // A connection from this host to its own public address never passes the firewall that hides its other services.
    if (syntax.url.port && addresses.some((entry) => isOwnAddress(entry.address))) {
      return { ok: false, reason: describe("apiDownloads.source.ownAddress") };
    }
    const selected = addresses[0]!;
    return {
      ok: true,
      resolution: {
        hostname,
        address: selected.address,
        port: downloadSourcePort(syntax.url),
      },
    };
  } catch {
    return { ok: false, reason: describe("apiDownloads.source.dnsFailed") };
  }
}
