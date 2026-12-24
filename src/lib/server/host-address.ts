import { isIP } from "node:net";

import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import type { TFn } from "@/lib/i18n/core";
import { expandIpv6Address, isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { resolveOutboundAddresses } from "@/lib/security/outbound-dns";
import type { ProfileSession } from "./service-internals";

function isLocalIpv4Octets(a: number, b: number): boolean {
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

/**
 * Narrow check for the hub's own host / link-local / cloud metadata literals
 * (localhost, .localhost, 127/8, 0/8, 169.254/16, ::1, ::, fe80::/10,
 * fd00:ec2::254, and IPv4-mapped/compatible IPv6 equivalents).
 * Deliberately excludes NAT64 (64:ff9b::/96), 6to4 (2002::/16), RFC1918, etc.
 * so platform administrators can still register remote VPS nodes on those ranges
 * without misclassifying them as local hub storage.
 */
export function isLocalHostLiteral(host: string) {
  const trimmed = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "localhost" || trimmed.endsWith(".localhost")) {
    return true;
  }
  const family = isIP(trimmed);
  if (family === 4) {
    const [a, b] = trimmed.split(".").map(Number);
    return isLocalIpv4Octets(a!, b!);
  }
  if (family === 6) {
    const parts = expandIpv6Address(trimmed);
    if (!parts) return false;
    const [first, second] = parts as [number, number, ...number[]];
    // :: (unspecified) and ::1 (loopback) and IPv4-compatible / IPv4-mapped IPv6
    if (parts.slice(0, 5).every((word) => word === 0) && (parts[5] === 0 || parts[5] === 0xffff)) {
      if (parts[5] === 0 && parts[6] === 0 && (parts[7] === 0 || parts[7] === 1)) return true;
      const highWord = parts[6]!;
      return isLocalIpv4Octets(highWord >> 8, highWord & 255);
    }
    // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfe80) return true;
    // EC2 IPv6 metadata endpoint fd00:ec2::254
    if (first === 0xfd00 && second === 0xec2 && parts.slice(2, 7).every((word) => word === 0) && parts[7] === 0x254) {
      return true;
    }
  }
  return false;
}

/**
 * Guard non-admin (customer) server creation/update against targeting the hub's
 * loopback, link-local/cloud metadata, or internal RFC1918/LAN networks — via
 * IP literals (including 127.0.0.2, ::ffff:7f00:1, 10.x, 169.254.169.254) OR
 * hostnames that DNS-resolve to any non-public address (or fail to resolve).
 * Platform administrators and system callers (no session) remain allowed to
 * manage private/local infrastructure.
 */
export async function assertServerHostAllowedForSession(
  host: string,
  session: Pick<ProfileSession, "roles"> | null | undefined,
  translate: TFn,
  sshPort?: number,
): Promise<void> {
  if (!session || isGlobalTeamManager({ roles: session.roles ?? [] })) return;
  const trimmed = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!trimmed || isLocalHostLiteral(trimmed) || trimmed.endsWith(".local") || trimmed.endsWith(".internal")) {
    throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
  }
  if (isIP(trimmed) !== 0) {
    if (isBlockedIpAddress(trimmed, false)) throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
    return;
  }
  let addresses: Array<{ address: string }> = [];
  try {
    addresses = await resolveOutboundAddresses(trimmed, AbortSignal.timeout(5_000));
  } catch {
    // A customer hostname without a vetted public answer cannot be saved, even as a draft.
    addresses = [];
  }
  if (!addresses.length && sshPort) throw new ForbiddenError(translate("backend.server.probe.dns", { host, port: sshPort }), { field: "host" });
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || isBlockedIpAddress(address, false))) {
    throw new ForbiddenError(translate("backend.server.localHostPlatformOnly"));
  }
}
