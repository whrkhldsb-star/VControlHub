import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { getAppSlug } from "@/lib/branding";
import { getSessionSigningSecret } from "@/lib/auth/session";

/**
 * How long a password stays entered. It was two minutes: a visitor who read
 * the file list of a protected folder for a moment found every Download and
 * Open answering with an error (S3-P2-6). The ticket is also renewed each
 * time it is used, so it runs out after half an hour without a download.
 */
const DOWNLOAD_TICKET_TTL_MS = 30 * 60 * 1000;
/**
 * How long a browser may read again a file it was already counted for: the
 * byte ranges a player asks for while a video plays, an inline view opened a
 * second time, the download after "Open file" (S3-P2-7). Long enough for a
 * film; the pass names the files, so it opens nothing else.
 *
 * The pass is the only thing that continues a counted download (FR2-P2-3). It
 * is signed with the control plane's key for one link and handed out with the
 * counted response, so presenting it proves that response was received; an
 * address and a browser name prove nothing of the kind.
 */
const VIEW_PASS_TTL_MS = 6 * 60 * 60 * 1000;
/** Files one pass remembers: the most recently counted ones of a shared folder. */
const VIEW_PASS_MAX_PATHS = 24;

type ShareDownloadTicketPayload = {
  shareId: string;
  tokenHash: string;
  exp: number;
  /** Fingerprint of the password the ticket was issued for (sharePasswordFingerprint); absent in older tickets. */
  pw?: string;
};

type ShareViewPassPayload = ShareDownloadTicketPayload & {
  /** Hashes of the paths this browser was counted for. */
  paths: string[];
};

/** The control plane alone holds the session key, including on installations with legacy gateways. */
function ticketKey(purpose: string): Buffer {
  return createHmac("sha256", getSessionSigningSecret()).update(purpose).digest();
}

function sign(payload: string, purpose = "share-download-ticket:v2"): string {
  return createHmac("sha256", ticketKey(purpose)).update(payload).digest("base64url");
}

function readSigned<T>(value: string, purpose?: string): Partial<T> | null {
  try {
    const [encoded, receivedSignature, extra] = value.split(".");
    if (!encoded || !receivedSignature || extra) return null;
    const expectedSignature = sign(encoded, purpose);
    const received = Buffer.from(receivedSignature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<T>;
  } catch {
    return null;
  }
}

function writeSigned(payload: object, purpose?: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded, purpose)}`;
}

export function getShareDownloadTicketCookieName(): string {
  return `${getAppSlug()}_share_download_ticket`;
}

/**
 * Which password a ticket was issued for, without carrying anything of it: a keyed hash of the stored
 * scrypt string, cut short. Editing a share's password (S3-5) changes it, so the unlocks made with the old
 * one end at once — a ticket is renewed on every use and would otherwise outlive the change indefinitely.
 */
export function sharePasswordFingerprint(passwordHash: string | null | undefined): string {
  return createHmac("sha256", ticketKey("share-password-fingerprint:v1")).update(passwordHash ?? "").digest("base64url").slice(0, 22);
}

/** Create a short-lived, token-bound proof of successful password verification. */
export function createShareDownloadTicket(input: { shareId: string; tokenHash: string; passwordHash?: string | null }): string {
  const payload: ShareDownloadTicketPayload = {
    shareId: input.shareId,
    tokenHash: input.tokenHash,
    exp: Date.now() + DOWNLOAD_TICKET_TTL_MS,
    ...(input.passwordHash !== undefined ? { pw: sharePasswordFingerprint(input.passwordHash) } : {}),
  };
  return writeSigned(payload);
}

/**
 * The grant of an unexpired ticket bound to this URL token: the share, and the fingerprint of the password
 * it was issued for (null in a ticket from before fingerprints, which a protected share no longer accepts).
 */
export function readShareDownloadTicket(ticket: string, tokenHash: string): { shareId: string; passwordFingerprint: string | null } | null {
  const payload = readSigned<ShareDownloadTicketPayload>(ticket);
  if (
    !payload ||
    typeof payload.shareId !== "string" ||
    typeof payload.tokenHash !== "string" ||
    typeof payload.exp !== "number" ||
    payload.exp <= Date.now() ||
    payload.tokenHash !== tokenHash
  ) {
    return null;
  }
  return { shareId: payload.shareId, passwordFingerprint: typeof payload.pw === "string" ? payload.pw : null };
}

/** Return the linked share id only for an unexpired ticket bound to this URL token. */
export function verifyShareDownloadTicket(ticket: string, tokenHash: string): string | null {
  return readShareDownloadTicket(ticket, tokenHash)?.shareId ?? null;
}

export const SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS = Math.ceil(DOWNLOAD_TICKET_TTL_MS / 1000);

const VIEW_PASS_PURPOSE = "share-view-pass:v1";

export function getShareViewPassCookieName(): string {
  return `${getAppSlug()}_share_view_pass`;
}

function viewPassPath(path: string) {
  return createHash("sha256").update(path).digest("base64url").slice(0, 22);
}

/** The pass a browser presents, or null when it is not a valid one for this link. */
export function readShareViewPass(pass: string | null | undefined, tokenHash: string) {
  const payload = pass ? readSigned<ShareViewPassPayload>(pass, VIEW_PASS_PURPOSE) : null;
  if (
    !payload ||
    typeof payload.shareId !== "string" ||
    payload.tokenHash !== tokenHash ||
    typeof payload.exp !== "number" ||
    payload.exp <= Date.now() ||
    !Array.isArray(payload.paths) ||
    !payload.paths.every((path) => typeof path === "string")
  ) {
    return null;
  }
  const paths = payload.paths as string[];
  return {
    shareId: payload.shareId,
    /** Whether this browser was already counted for a download of `path`. */
    covers: (shareId: string, path: string) => shareId === payload.shareId && paths.includes(viewPassPath(path)),
    paths,
  };
}

/**
 * The pass after a download of `path` was counted. It keeps the files the
 * browser was counted for before, newest first. Only a counted download
 * renews it: reading a file again never does.
 */
export function extendShareViewPass(
  current: ReturnType<typeof readShareViewPass>,
  input: { shareId: string; tokenHash: string; path: string },
): { value: string; maxAgeSeconds: number } {
  const kept = current && current.shareId === input.shareId ? current.paths : [];
  const added = viewPassPath(input.path);
  const payload: ShareViewPassPayload = {
    shareId: input.shareId,
    tokenHash: input.tokenHash,
    exp: Date.now() + VIEW_PASS_TTL_MS,
    paths: [added, ...kept.filter((path) => path !== added)].slice(0, VIEW_PASS_MAX_PATHS),
  };
  return { value: writeSigned(payload, VIEW_PASS_PURPOSE), maxAgeSeconds: Math.ceil(VIEW_PASS_TTL_MS / 1000) };
}
