import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn() }, role: { findUnique: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    apiToken: { count: vi.fn().mockResolvedValue(0) },
    setting: { findUnique: vi.fn(), findMany: vi.fn() },
  },
  jar: new Map<string, string>(), csrf: vi.fn(), publish: vi.fn(), revoke: vi.fn(), audit: vi.fn(), checkSecret: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: io.db, isUniqueViolation: () => false }));
vi.mock("@/lib/runtime-settings/service", async original => ({ ...await original<typeof import("@/lib/runtime-settings/service")>(),
  getRuntimeSettingNumbers: () => ({ "security.loginLockoutClientFailures": 5, "security.loginLockoutAccountFailures": 25, "security.loginLockoutMinutes": 15 }),
  getRuntimeSettingNumber: async () => 2592000,
}));
import { clearLoginFailureAsync, isAccountLockedAsync, settleLoginAttemptAsync } from "@/lib/rate-limit";
import { recordLoginFailureAsync, reserveLoginAttemptAsync } from "@/lib/auth/login-lockout";
import { getRateLimitStore } from "@/lib/rate-limit-store";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  io.jar.clear(); io.jar.set("vps-locale", "en");
  io.db.setting.findUnique.mockResolvedValue(null);
  io.db.setting.findMany.mockResolvedValue([]);
  io.db.revokedSession.findUnique.mockResolvedValue(null);
  io.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!parts.join("?").includes('AS "roleKeys"')) return [];
    const row = (await io.db.user.findUnique()) as { roles: Array<{ role: { key: string } }> } | null;
    if (!row) return [];
    return Promise.all((JSON.parse(inputs) as [string, string | null, string][]).map(async ([, selectedTeamId, sid]) => ({ ...row,
      roleKeys: row.roles.map(({ role }) => role.key), selectedTeamId, memberTeamId: null, identityPermissions: null,
      revoked: !!await io.db.revokedSession.findUnique({ where: { sid } }) })));
  });
  io.db.role.findUnique.mockResolvedValue({ id: "admin-role" });
  io.audit.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("S1-P2-5: independent login budgets", () => {
  it("does not let a submitted username address a client or reservation bucket", async () => {
    const name = "aw1-login", ip = "192.0.2.71";
    for (let i = 0; i < 5; i++) await recordLoginFailureAsync(name, ip);
    expect(await isAccountLockedAsync(name + "@" + ip, "192.0.2.72")).toMatchObject({ locked: false });
    const held = await reserveLoginAttemptAsync(name, "192.0.2.72");
    if (!held.reserved) throw new Error("Expected a free slot on the second client");
    for (const other of ["login-attempt:" + name, held.reservation.accountKey, held.reservation.clientKey]) {
      await recordLoginFailureAsync(other, ip); await clearLoginFailureAsync(other, ip);
    }
    const store = getRateLimitStore();
    expect(await store.settleChallenge(held.reservation.accountKey, held.reservation.ticket, true, 60_000, 1)).toBe(true);
    await settleLoginAttemptAsync(held.reservation, false);
    await clearLoginFailureAsync(name, ip); await clearLoginFailureAsync(name, "192.0.2.72");
  });
});
