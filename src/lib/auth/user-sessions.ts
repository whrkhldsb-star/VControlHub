/**
 * The devices an account is signed in on: the security page's list, read from `user_sessions` (./session-use
 * writes it once a cookie was accepted).
 *
 * The list shows what `verifySessionToken` would still accept: a sign-in whose cookie has not expired, that is not
 * revoked, and that was minted under the account's current epoch (every password write advances the epoch too, so
 * this also leaves out the sign-ins a new password ended). The device of the request itself is always in it, first
 * and marked, even before its first write lands. Signing one out is `revokeSignIns`, the cookie sign-out's
 * revocation under its row lock, and only for a sign-in of the account itself: anyone else's id answers as an
 * unknown one does. API tokens, pending second-factor tickets and share visitors are never rows here.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { accountSecurityAuditTeam, auditUserAction } from "./audit-log";
import { revokeSignIns, verifiedSessionSignIn, type SessionPayload } from "./session";
import { storedUserAgent, type SessionSeenFrom } from "./session-use";
import { describeUserAgent, DEVICE_BROWSER_NAMES, DEVICE_SYSTEM_NAMES, type SignedInDevice } from "./user-agent-label";

/** The list reads this many sign-ins, most recently used first; an account signing in by script may have more. */
export const MAX_LISTED_DEVICES = 200;
/** Devices an audit record of "sign out all others" names one by one. */
const MAX_AUDITED_DEVICES = 20;

type DeviceRow = { sid: string; signedInAt: Date; lastSeenAt: Date; expiresAt: Date; ip: string | null; userAgent: string | null };

/** The account's sign-ins that would still be accepted, most recently used first. */
function liveDeviceRows(db: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string, now: Date, filter: Prisma.Sql, limit?: number) {
  return db.$queryRaw<DeviceRow[]>`
    SELECT s.sid, s."signedInAt", s."lastSeenAt", s."expiresAt", s.ip, s."userAgent"
    FROM user_sessions s JOIN "User" u ON u.id = s."userId"
    WHERE s."userId" = ${userId} AND s."expiresAt" > ${now} AND s.epoch = u."sessionEpoch"
      AND NOT EXISTS (SELECT FROM revoked_session_ids r WHERE r.sid = s.sid)
      ${filter}
    ORDER BY s."lastSeenAt" DESC, s.sid
    ${limit === undefined ? Prisma.empty : Prisma.sql`LIMIT ${limit}`}`;
}

function toDevice(row: Omit<DeviceRow, "expiresAt">, current: boolean): SignedInDevice {
  return {
    id: row.sid,
    current,
    ...describeUserAgent(row.userAgent),
    ip: row.ip,
    userAgent: row.userAgent,
    signedInAt: row.signedInAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

export async function listSignedInDevices(
  session: SessionPayload,
  here: SessionSeenFrom,
  now = new Date(),
): Promise<{ devices: SignedInDevice[]; truncated: boolean }> {
  const current = verifiedSessionSignIn(session);
  const rows = await liveDeviceRows(prisma, session.userId, now, Prisma.empty, MAX_LISTED_DEVICES + 1);
  const truncated = rows.length > MAX_LISTED_DEVICES;
  const devices = rows.slice(0, MAX_LISTED_DEVICES).filter((row) => row.sid !== current?.sid).map((row) => toDevice(row, false));
  if (current) {
    // This request is the device's latest use: its own address and browser, and "now".
    const stored = rows.find((row) => row.sid === current.sid);
    devices.unshift(toDevice({
      sid: current.sid,
      signedInAt: stored?.signedInAt ?? new Date(current.signedInAt),
      lastSeenAt: now,
      ip: here.ip,
      userAgent: storedUserAgent(here.userAgent),
    }, true));
  }
  return { devices, truncated };
}

/** What an audit record says about a device: its browser, system and address, never its revocation key. */
function auditedDevice(row: DeviceRow) {
  const { browser, system } = describeUserAgent(row.userAgent);
  return { browser: browser ? DEVICE_BROWSER_NAMES[browser] : null, system: system ? DEVICE_SYSTEM_NAMES[system] : null, ip: row.ip };
}

/** Who signed the devices out, for the audit record. */
type Actor = { session: SessionPayload; ip: string };

/**
 * Sign out one other device of the account. Returns its revocation key, for the caller's socket teardown. The
 * device in use is refused (its own sign-out clears its cookies too); a key that names no live sign-in of this
 * account, someone else's included, is not found.
 */
export async function signOutDevice({ session, ip }: Actor, id: string, now = new Date()): Promise<{ sid: string }> {
  if (id === verifiedSessionSignIn(session)?.sid) throw new ValidationError(apiCopy("apiCopy.signedInDevice.isThisDevice"));
  const [device] = await revokeSignIns(session.userId, (tx) => liveDeviceRows(tx, session.userId, now, Prisma.sql`AND s.sid = ${id}`, 1));
  if (!device) throw new NotFoundError(apiCopy("apiCopy.signedInDevice.notFound"));
  await auditUserAction(session.userId, "auth.signout_device", { username: session.username, ip, device: auditedDevice(device) },
    "INFO", accountSecurityAuditTeam(session));
  return { sid: device.sid };
}

/** Sign out every listed device of the account but the one in use. Returns their revocation keys. */
export async function signOutOtherDevices({ session, ip }: Actor, now = new Date()): Promise<{ sids: string[] }> {
  const current = verifiedSessionSignIn(session);
  const others = current ? Prisma.sql`AND s.sid <> ${current.sid}` : Prisma.empty;
  const devices = await revokeSignIns(session.userId, (tx) => liveDeviceRows(tx, session.userId, now, others));
  if (devices.length > 0) {
    await auditUserAction(session.userId, "auth.signout_others", {
      username: session.username,
      ip,
      count: devices.length,
      devices: devices.slice(0, MAX_AUDITED_DEVICES).map(auditedDevice),
    }, "INFO", accountSecurityAuditTeam(session));
  }
  return { sids: devices.map((device) => device.sid) };
}
