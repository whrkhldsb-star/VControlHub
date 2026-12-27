// @vitest-environment node
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { bumpUserSessionEpoch, createSessionToken, reissueSessionForTeam, verifiedSessionSignIn, verifySessionToken } from "../session";
import { SESSION_USE_WRITE_INTERVAL_MS, writeSessionUse, type SessionUse } from "../session-use";
import { listSignedInDevices, signOutDevice, signOutOtherDevices } from "../user-sessions";

const CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const EDGE_ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("signed-in devices (PostgreSQL)", () => {
  const mint = (userId: string) => createSessionToken({ userId, username: userId, roles: [], mustChangePassword: false, currentTeamId: null });
  const rowsOf = (userId: string) => prisma.userSession.findMany({ where: { userId }, orderBy: { signedInAt: "asc" } });
  /** Verify like a page or API request from this browser and address, and wait for its device row to land. */
  async function use(token: string, userAgent: string, ip: string) {
    const session = await verifySessionToken(token, { ip, userAgent });
    const sid = verifiedSessionSignIn(session)!.sid;
    await expect.poll(() => prisma.userSession.findUnique({ where: { sid } })).not.toBeNull();
    return { session, sid };
  }

  // Revocations, audit entries and delayed device writes all belong to one test's accounts.
  async function createAccounts() {
    assertDisposableTestDatabase();
    const prefix = `devices-${randomUUID()}`;
    const owner = `${prefix}-owner`, other = `${prefix}-other`, team = `${prefix}-team`;
    const role = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    await prisma.team.create({ data: { id: team, slug: team, name: team } });
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "original", roles: { create: { roleId: role.id } } } });
    await prisma.user.create({ data: { id: other, username: other, passwordHash: "original" } });
    return { owner, other, team };
  }

  it("makes one row at sign-in, and a customer switch keeps it", async () => {
    const { owner, team } = await createAccounts();
    const token = await mint(owner);
    const first = await use(token, CHROME_WINDOWS, "198.51.100.7");
    const switched = await reissueSessionForTeam(token, team);
    const again = await verifySessionToken(switched.token, { ip: "198.51.100.7", userAgent: CHROME_WINDOWS });
    expect(verifiedSessionSignIn(again)?.sid).toBe(first.sid);
    // A write after the window, from the switched cookie, still lands on the same row.
    const [row] = await rowsOf(owner);
    expect(await writeSessionUse({ sid: first.sid, userId: owner, signedInAt: Date.now(), expiresAt: Date.now() + 3_600_000, epoch: 0, ip: "198.51.100.8", userAgent: CHROME_WINDOWS }, row!.lastSeenAt.getTime() + SESSION_USE_WRITE_INTERVAL_MS)).toBe(true);
    const rows = await rowsOf(owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sid: first.sid, ip: "198.51.100.8", userAgent: CHROME_WINDOWS, signedInAt: row!.signedInAt });
    const { devices } = await listSignedInDevices(again, { ip: "198.51.100.7", userAgent: CHROME_WINDOWS });
    expect(devices).toEqual([expect.objectContaining({ id: first.sid, current: true, browser: "chrome", system: "windows", ip: "198.51.100.7" })]);
  });

  it("lists a session signed in before the table existed with its first use, and the sign-in time from its cookie", async () => {
    const { owner } = await createAccounts();
    const signedIn = Date.now() - 2 * 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"], now: signedIn });
    const token = await mint(owner);
    vi.useRealTimers();
    expect(await rowsOf(owner)).toEqual([]);
    const { sid } = await use(token, SAFARI_IPHONE, "203.0.113.9");
    const [row] = await rowsOf(owner);
    expect(row).toMatchObject({ sid, ip: "203.0.113.9" });
    expect(row!.signedInAt.getTime()).toBe(signedIn);
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(signedIn + 3_500_000);
  });

  it("writes last-seen at most once per window, also when two processes note it at the same moment", async () => {
    const { owner, other } = await createAccounts();
    const at = Date.now();
    const base: SessionUse = { sid: randomUUID().replaceAll("-", "").slice(0, 22), userId: owner, signedInAt: at, expiresAt: at + 86_400_000, epoch: 0, ip: "192.0.2.1", userAgent: CHROME_WINDOWS };
    // Two first uses at once: one row, one write.
    expect((await Promise.all([writeSessionUse(base, at), writeSessionUse(base, at + 1)])).filter(Boolean)).toHaveLength(1);
    expect(await writeSessionUse(base, at + 60_000)).toBe(false);
    expect(await writeSessionUse(base, at + SESSION_USE_WRITE_INTERVAL_MS - 1)).toBe(false);
    const later = at + SESSION_USE_WRITE_INTERVAL_MS + 1;
    expect((await Promise.all([writeSessionUse(base, later), writeSessionUse(base, later + 1), writeSessionUse(base, later + 2)])).filter(Boolean)).toHaveLength(1);
    // A cookie re-minted under a later epoch (a password change) writes at once; the epoch never goes back.
    expect(await writeSessionUse({ ...base, epoch: 1 }, later + 10)).toBe(true);
    expect(await writeSessionUse({ ...base, epoch: 0 }, later + 20)).toBe(false);
    expect(await prisma.userSession.findUnique({ where: { sid: base.sid } })).toMatchObject({ epoch: 1 });
    // A row never moves to another account.
    expect(await writeSessionUse({ ...base, userId: other, epoch: 5 }, later + 30 + SESSION_USE_WRITE_INTERVAL_MS)).toBe(false);
  });

  it("signs out one device and no other, refuses another account's, and leaves this one to its own sign-out", async () => {
    const { owner, other } = await createAccounts();
    const here = await use(await mint(owner), CHROME_WINDOWS, "198.51.100.1");
    const phone = await use(await mint(owner), SAFARI_IPHONE, "203.0.113.2");
    const tablet = await use(await mint(owner), EDGE_ANDROID, "203.0.113.3");
    const theirs = await use(await mint(other), CHROME_WINDOWS, "192.0.2.4");
    const phoneToken = (await prisma.userSession.findUnique({ where: { sid: phone.sid } }))!;
    expect(phoneToken.epoch).toBe(0);

    await signOutDevice({ session: here.session, ip: "198.51.100.1" }, phone.sid);
    const { devices } = await listSignedInDevices(here.session, { ip: "198.51.100.1", userAgent: CHROME_WINDOWS });
    expect(devices.map((device) => [device.id, device.current])).toEqual([[here.sid, true], [tablet.sid, false]]);
    expect(await prisma.revokedSession.findUnique({ where: { sid: phone.sid } })).toMatchObject({ userId: owner });
    expect(await prisma.revokedSession.findUnique({ where: { sid: tablet.sid } })).toBeNull();

    await expect(signOutDevice({ session: here.session, ip: "198.51.100.1" }, theirs.sid)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(signOutDevice({ session: here.session, ip: "198.51.100.1" }, phone.sid)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(signOutDevice({ session: here.session, ip: "198.51.100.1" }, here.sid)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await prisma.revokedSession.findUnique({ where: { sid: theirs.sid } })).toBeNull();

    const audit = await prisma.auditLog.findFirst({ where: { actorId: owner, action: "auth.signout_device" } });
    expect(audit?.detail).toEqual({ username: owner, ip: "198.51.100.1", device: { browser: "Safari", system: "iPhone", ip: "203.0.113.2" } });
    expect(JSON.stringify(audit?.detail)).not.toContain(phone.sid);
  });

  it("ends a signed-out device's cookie and keeps the others accepted", async () => {
    const { owner } = await createAccounts();
    const here = await mint(owner), phone = await mint(owner);
    const { session } = await use(here, CHROME_WINDOWS, "198.51.100.1");
    const { sid } = await use(phone, SAFARI_IPHONE, "203.0.113.2");
    await signOutDevice({ session, ip: "198.51.100.1" }, sid);
    await expect(verifySessionToken(phone)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(verifySessionToken(here)).resolves.toMatchObject({ userId: owner });
  });

  it("signs out all others and keeps this one", async () => {
    const { owner, other } = await createAccounts();
    const here = await mint(owner), phone = await mint(owner), tablet = await mint(owner), theirs = await mint(other);
    const { session, sid } = await use(here, CHROME_WINDOWS, "198.51.100.1");
    await use(phone, SAFARI_IPHONE, "203.0.113.2");
    await use(tablet, EDGE_ANDROID, "203.0.113.3");
    await use(theirs, CHROME_WINDOWS, "192.0.2.4");
    const { sids } = await signOutOtherDevices({ session, ip: "198.51.100.1" });
    expect(sids).not.toContain(sid);
    for (const token of [phone, tablet]) await expect(verifySessionToken(token)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    for (const token of [here, theirs]) await expect(verifySessionToken(token)).resolves.toBeTruthy();
    const { devices } = await listSignedInDevices(session, { ip: "198.51.100.1", userAgent: CHROME_WINDOWS });
    expect(devices.map((device) => device.id)).toEqual([sid]);
    const audit = await prisma.auditLog.findFirst({ where: { actorId: owner, action: "auth.signout_others" }, orderBy: { createdAt: "desc" } });
    expect(audit?.detail).toMatchObject({ count: sids.length });
  });

  it("empties the list when the account's epoch moves on (sign out everywhere, a new password)", async () => {
    const { owner } = await createAccounts();
    await use(await mint(owner), SAFARI_IPHONE, "203.0.113.2");
    await bumpUserSessionEpoch(owner);
    const { session, sid } = await use(await mint(owner), CHROME_WINDOWS, "198.51.100.1");
    const { devices } = await listSignedInDevices(session, { ip: "198.51.100.1", userAgent: CHROME_WINDOWS });
    expect(devices.map((device) => device.id)).toEqual([sid]);
  });

  it("accepts the request when the table cannot be written, and does not wait for a slow one", async () => {
    const { owner } = await createAccounts();
    const token = await mint(owner);
    await prisma.$executeRawUnsafe(`ALTER TABLE user_sessions RENAME TO user_sessions_away`);
    const warnings = vi.spyOn(console, "warn");
    try {
      await expect(verifySessionToken(token, { ip: "198.51.100.1", userAgent: CHROME_WINDOWS })).resolves.toMatchObject({ userId: owner });
      await vi.waitFor(() => expect(warnings).toHaveBeenCalledWith(expect.stringContaining("auth:session-use")));
    } finally {
      warnings.mockRestore();
      await prisma.$executeRawUnsafe(`ALTER TABLE user_sessions_away RENAME TO user_sessions`);
    }
    // A table held by a long lock: the cookie is accepted at once while the write waits.
    const locker = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL });
    await locker.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE user_sessions IN ACCESS EXCLUSIVE MODE");
      await expect(verifySessionToken(await mint(owner), { ip: "198.51.100.1", userAgent: CHROME_WINDOWS })).resolves.toMatchObject({ userId: owner });
      await expect.poll(async () => {
        const { rows } = await locker.query("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))");
        return rows.length;
      }).toBeGreaterThan(0);
    } finally {
      await locker.query("ROLLBACK");
      await locker.end();
    }
    await expect.poll(() => rowsOf(owner)).toHaveLength(1);
  });
});
