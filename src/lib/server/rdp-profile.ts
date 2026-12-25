import { isIP } from "node:net";
import { z } from "zod";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";

/** A customer's node: public canonical IPv4 only — no DNS rebinding, no LAN pivot through the gateway. */
export function assertPublicRdpHost(host: string) {
  const parts = host.split(".").map(Number);
  const [a = 0, b = 0] = parts;
  if (isIP(host) !== 4 || parts.join(".") !== host || a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19))) {
    throw new ValidationError(t("backend.rdp.publicHost"));
  }
}

/** Who registered a Windows node decides where it may point (Server.origin). */
export type RdpHostOrigin = "PLATFORM" | "CUSTOMER";

const RDP_HOSTNAME = /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(?:\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*\.?$/;

/** An IPv4 or IPv6 literal (brackets allowed) or a DNS host name: never a URL, a port, credentials or blanks. */
export function isRdpHostSyntax(host: string) {
  const value = host.replace(/^\[(.+)\]$/, "$1");
  return isIP(value) !== 0 || RDP_HOSTNAME.test(value);
}

/**
 * The hub itself, link-local addresses and cloud metadata are never a desktop, whoever registered the node:
 * guacd runs beside the control plane and would connect there. Private, VPN and IPv6 networks are fine.
 */
export function isReservedRdpAddress(address: string) {
  return isBlockedIpAddress(address, { allowPrivate: true, allowLoopback: false });
}

/** The same address syntax as an SSH host, in the sentences schema checks share. */
export const rdpHostSchema = z.string().trim()
  .min(2, "IP address or hostname is required")
  .max(255, "IP address or hostname is too long")
  .refine(value => !value.startsWith("-"), "Host must not begin with '-'")
  .refine(value => isRdpHostSyntax(value), "Host contains invalid characters");

/** A customer's node in the form of a schema check (see assertPublicRdpHost for the one requests are refused with). */
export const customerRdpHostSchema = rdpHostSchema
  .refine(value => { try { assertPublicRdpHost(value); return true; } catch { return false; } }, "RDP requires a public IPv4 address");

/**
 * Where a Windows node may point. A customer's node stays on a public IPv4 literal. A node the platform registered
 * may also be a private, LAN or VPN address, an IPv6 address or a host name — as its SSH servers may — but never
 * the hub itself, a link-local or a metadata address. A host name is checked again by what it resolves to before
 * each connection, and the gateway is then sent to that checked address (resolveRdpConnectAddress).
 */
export function assertRdpHostAllowed(host: string, origin: RdpHostOrigin | null | undefined) {
  if (origin === "CUSTOMER") {
    if (!customerRdpHostSchema.safeParse(host).success) throw new ValidationError(t("backend.rdp.publicHost"));
    return;
  }
  const value = host.replace(/^\[(.+)\]$/, "$1").toLowerCase();
  const literal = isIP(value) !== 0;
  if (!isRdpHostSyntax(host) || value === "localhost" || value.endsWith(".localhost") || (literal && isReservedRdpAddress(value))) {
    throw new ValidationError(t("backend.rdp.hostNotAllowed"));
  }
}

export const rdpCertificateSha256Schema = z.string().regex(/^(?:[a-fA-F0-9]{64}|(?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}|)$/, "Use 64 hexadecimal characters or 32 colon-separated bytes").default("").transform(v => v.replaceAll(":", "").toLowerCase());
export const rdpProfileSchema = z.object({
  name: z.string().trim().min(2).max(64),
  // Syntax only: which addresses a node may use depends on who registered it (assertRdpHostAllowed).
  host: rdpHostSchema.transform(value => value.replace(/^\[(.+)\]$/, "$1")),
  port: z.coerce.number().int().min(1).max(65535).default(3389),
  username: z.string().trim().min(1).max(128).regex(/^[^\x00-\x1f\x7f]+$/),
  password: z.string().min(1).max(1024).refine(v => !v.includes("\0")),
  domain: z.string().trim().max(128).regex(/^[A-Za-z0-9._-]*$/).default(""),
  certificateSha256: rdpCertificateSha256Schema,
  ignoreCertificate: z.boolean().default(false),
  description: z.string().trim().max(255).default(""),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).default([]),
}).refine(data => !data.certificateSha256 || !data.ignoreCertificate, { message: "Certificate pinning cannot be combined with ignore certificate" });

/**
 * Whether this deployment attests that its guacd enforces `cert-fingerprints`
 * (RDP_EXCLUSIVE_PIN_GATEWAY=true). Stock guacd ignores the pin, so a node that
 * carries one is refused rather than connected unverified.
 */
export function rdpCertificatePinSupported(): boolean {
  return process.env.RDP_EXCLUSIVE_PIN_GATEWAY === "true";
}
