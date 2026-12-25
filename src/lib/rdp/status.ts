/**
 * Statuses the gateway sends when its own session policy ends a desktop
 * (runtime.rdpIdleTimeoutSec, runtime.rdpMaxSessionSec). Client-safe.
 *
 * They lie outside the codes Guacamole assigns: a status guacd reports itself
 * (0x0308 for a browser that stopped answering, 0x020A for Windows' own idle
 * limit) keeps its meaning, and the page can tell "the platform ended this
 * desktop" from a dropped connection, which it reconnects.
 */
export const RDP_STATUS_IDLE_LIMIT = 0x0a01;
export const RDP_STATUS_TIME_LIMIT = 0x0a02;

/**
 * Why the gateway refused a desktop before it started, in the same private range. Every refusal used to be the
 * same "connection failed": a missing permission, a ticket used up, a gateway that is down and a full gateway
 * need four different things from the person looking at it.
 */
/** No permission for remote desktops (or for this node), or the sign-in must change its password first. */
export const RDP_STATUS_DENIED = 0x0a03;
/** The one-time ticket was used already, expired (it lives 30 seconds) or belongs to another sign-in. */
export const RDP_STATUS_TICKET_EXPIRED = 0x0a04;
/** guacd, the remote desktop gateway, does not answer. */
export const RDP_STATUS_GATEWAY_DOWN = 0x0a05;
/** The gateway already serves as many desktops as one hub process allows (RDP_GATEWAY_SESSION_CAP). */
export const RDP_STATUS_GATEWAY_FULL = 0x0a06;
/** Windows answered with a TLS certificate the node does not trust (a pinned fingerprint that no longer matches). */
export const RDP_STATUS_CERTIFICATE = 0x0a07;

/** Concurrent desktops one hub process serves (all users together). */
export const RDP_GATEWAY_SESSION_CAP = 20;

/** Guacamole's own upstream statuses the gateway passes on from guacd. */
export const GUAC_UPSTREAM_TIMEOUT = 0x0202;
export const GUAC_UPSTREAM_ERROR = 0x0203;
export const GUAC_UPSTREAM_NOT_FOUND = 0x0207;
export const GUAC_UPSTREAM_UNAVAILABLE = 0x0208;

/**
 * Whether guacd's own words for a failed connection are about the TLS certificate (FreeRDP's verification): a
 * certificate that does not match the node's pin, or one nothing trusts. Read in English, as guacd writes it.
 */
export function isCertificateFailureMessage(message: string): boolean {
  return /certificate|fingerprint|\btls\b|x509|ssl/i.test(message);
}
