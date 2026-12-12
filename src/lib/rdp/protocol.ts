import { isIP } from "node:net";
import { BusinessError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { resolveOutboundAddresses } from "@/lib/security/outbound-dns";
import { assertRdpHostAllowed, isReservedRdpAddress, type RdpHostOrigin } from "@/lib/server/rdp-profile";

export { assertRdpHostAllowed, type RdpHostOrigin };
export {
  assertPublicRdpHost,
  customerRdpHostSchema,
  isRdpHostSyntax,
  rdpCertificateSha256Schema,
  rdpHostSchema,
  rdpProfileSchema,
} from "@/lib/server/rdp-profile";

const RDP_ADDRESS_LITERAL = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|[0-9a-f:]*:[0-9a-f:]*(?:\d{1,3}(?:\.\d{1,3}){3})?)$/i;

/**
 * `host` as an address the gateway can only dial as it is written (brackets dropped), or null when it is, or
 * could be read as, a name the gateway would look up itself. Syntax only and on the strict side: a canonical
 * dotted quad, or hexadecimal groups with a colon, which no host name can contain.
 */
export function rdpAddressLiteral(host: string): string | null {
 const value = host.replace(/^\[(.+)\]$/, "$1");
 return RDP_ADDRESS_LITERAL.test(value) ? value : null;
}

/**
 * The address the gateway connects to for a node, checked once: a literal is itself, and a platform node's host
 * name is resolved here, right before a connection. Every address the name has must be one a desktop may have
 * (see assertRdpHostAllowed), and a name that does not resolve is refused with its own reason. A customer's node
 * is never a name.
 *
 * The caller hands guacd the address returned here, never the name. guacd resolving the name a second time was
 * a rebinding window: a name could answer this check with a server and guacd's lookup, a moment later, with the
 * hub itself or a metadata address. An IPv4 address is preferred: the gateway often has no IPv6 route.
 */
export async function resolveRdpConnectAddress(host: string, origin: RdpHostOrigin | null | undefined): Promise<string> {
 assertRdpHostAllowed(host, origin);
 const value = host.replace(/^\[(.+)\]$/, "$1");
 if (origin === "CUSTOMER" || isIP(value) !== 0) return value;
 let addresses: Array<{ address: string }>;
 try {
  addresses = await resolveOutboundAddresses(value, AbortSignal.timeout(5_000));
 } catch {
  throw new BusinessError(t("backend.rdp.hostUnresolvable", { host: value }));
 }
 if (addresses.length === 0) throw new BusinessError(t("backend.rdp.hostUnresolvable", { host: value }));
 if (addresses.some(({ address }) => isIP(address) === 0 || isReservedRdpAddress(address))) {
  throw new ValidationError(t("backend.rdp.hostNotAllowed"));
 }
 return (addresses.find(({ address }) => isIP(address) === 4) ?? addresses[0]!).address;
}

/** The same check, for callers that only need the refusal (see resolveRdpConnectAddress). */
export async function assertRdpHostResolvesSafely(host: string, origin: RdpHostOrigin | null | undefined) {
 await resolveRdpConnectAddress(host, origin);
}

/**
 * A node reached by name is connected by the address the name was checked against, so the gateway can no longer
 * match the certificate's name: only a pinned fingerprint, or an explicit decision not to verify, says which
 * certificate is expected. Refused here with that reason, not left to fail as a certificate error in the gateway.
 */
export function assertRdpNameCertificatePolicy(target: { rdpCertificateSha256?: string | null; rdpIgnoreCertificate?: boolean | null }) {
 if (!target.rdpCertificateSha256 && target.rdpIgnoreCertificate !== true) {
  throw new BusinessError(t("backend.rdp.hostNameNeedsCertificate"));
 }
}

export function instruction(...elements: string[]) {
 return elements.map(value => `${Array.from(value).length}.${value}`).join(",") + ";";
}
/** Guacamole counts Unicode codepoints, not UTF-8 bytes or UTF-16 code units. */
export class GuacParser {
 private prefix = "";
 private remaining: number | null = null;
 private element = "";
 private trailingHighSurrogate = "";
 private elements: string[] = [];
 private instructionLength = 0;
 constructor(private readonly onInstruction: (elements: string[]) => void, private readonly maxInstructionLength = 2_000_000) {}
 feed(chunk: string) {
  chunk = this.trailingHighSurrogate + chunk;
  this.trailingHighSurrogate = "";
  let pos = 0;
  while (pos < chunk.length) {
   if (this.remaining === null) {
    const ch = chunk[pos++]!;
    if (++this.instructionLength > this.maxInstructionLength) throw new Error("Guacamole frame too large");
    if (ch !== ".") {
     if (ch < "0" || ch > "9" || this.prefix.length === 7) throw new Error("Invalid frame length");
     this.prefix += ch;
     continue;
    }
    if (!this.prefix) throw new Error("Invalid frame length");
    this.remaining = Number(this.prefix);
    this.prefix = "";
    if (this.remaining > 1_000_000) throw new Error("Guacamole element too large");
   }
   // Consume each codepoint once, even when a single element spans many network reads.
   const start = pos;
   while (this.remaining > 0 && pos < chunk.length) {
    const point = chunk.codePointAt(pos)!;
    if (point >= 0xd800 && point <= 0xdbff && pos + 1 === chunk.length) break;
    pos += point > 0xffff ? 2 : 1;
    this.remaining--;
   }
   this.instructionLength += pos - start;
   if (this.instructionLength > this.maxInstructionLength) throw new Error("Guacamole frame too large");
   this.element += chunk.slice(start, pos);
   if (this.remaining > 0) { this.trailingHighSurrogate = chunk.slice(pos); return; }
   if (pos === chunk.length) return;
   const separator = chunk[pos++];
   if (separator !== "," && separator !== ";") throw new Error("Invalid frame separator");
   if (++this.instructionLength > this.maxInstructionLength) throw new Error("Guacamole frame too large");
   this.elements.push(this.element);
   if (this.elements.length > 256) throw new Error("Too many elements");
   this.element = "";
   this.remaining = null;
   if (separator === ";") { const row = this.elements; this.elements = []; this.instructionLength = 0; this.onInstruction(row); }
  }
 }
}
export function validateClientInstruction(row: string[], options?: { clipboard?: boolean }) {
 const [op, ...args] = row;
 // Image streams need ACKs too; never permit client blob/file creation.
 if (op === "ack") return args.length === 3 && /^\d{1,10}$/.test(args[0]!) && Number(args[0]) <= 0x7fffffff && args[1]!.length <= 256 && /^\d{1,5}$/.test(args[2]!) && Number(args[2]) <= 0xffff;
 if (op === "") return args.length === 2 && args[0] === "ping" && /^\d{1,16}$/.test(args[1]!) && Number.isSafeInteger(Number(args[1]));
 // Clipboard is the ONLY client-created stream type allowed, and only when the
 // deployment opts in. Data flows as bounded base64 `blob` chunks on the same
 // stream index the `clipboard` instruction allocated.
 if (options?.clipboard) {
  if (op === "clipboard") return args.length === 2 && /^\d{1,10}$/.test(args[0]!) && Number(args[0]) <= 0x7fffffff && /^text\/plain(;|$)/.test(args[1]!) && args[1]!.length <= 40;
  if (op === "blob") return args.length === 2 && /^\d{1,10}$/.test(args[0]!) && Number(args[0]) <= 0x7fffffff && args[1]!.length <= 6048 && /^[A-Za-z0-9+/=]*$/.test(args[1]!);
  if (op === "end") return args.length === 1 && /^\d{1,10}$/.test(args[0]!) && Number(args[0]) <= 0x7fffffff;
 }
 if (!args.every(v => /^\d{1,16}$/.test(v) && Number.isSafeInteger(Number(v)))) return false;
 const nums = args.map(Number);
 switch (op) {
  case "sync": return nums.length >= 1 && nums.length <= 2;
  case "key": return nums.length === 2 && nums[0]! <= 0x1fffffff && nums[1]! <= 1;
  case "mouse": return nums.length === 3 && nums[0]! <= 8192 && nums[1]! <= 8192 && nums[2]! <= 31;
  case "size": return nums.length === 2 && nums.every(n => n >= 200 && n <= 4096);
  case "disconnect": return nums.length === 0;
  case "nop": return nums.length === 0;
  default: return false;
 }
}
