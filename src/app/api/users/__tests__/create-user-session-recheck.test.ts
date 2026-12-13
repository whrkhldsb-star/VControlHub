import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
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
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => io.jar.has(name) ? { value: io.jar.get(name) } : undefined, delete: (name: string) => io.jar.delete(name) }) }));
vi.mock("next/navigation", async original => ({ ...await original<typeof import("next/navigation")>(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/auth/session", async original => ({ ...await original<typeof import("@/lib/auth/session")>(), revokeSessionToken: io.revoke }));
vi.mock("@/lib/auth/audit-log", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/audit-log")>(), auditUserAction: io.audit, auditSystemAction: io.audit }));
vi.mock("@/lib/settings/turnstile-client", () => ({ checkTurnstileSecret: io.checkSecret }));
vi.mock("@/lib/settings/runtime", async original => ({ ...await original<typeof import("@/lib/settings/runtime")>(),
  getRuntimeSettingNumbers: () => ({ "security.loginLockoutClientFailures": 5, "security.loginLockoutAccountFailures": 25, "security.loginLockoutMinutes": 15 }),
  getRuntimeSettingNumber: async () => 2592000,
}));
import { POST as createUser } from "@/app/api/users/route";
import { createSessionToken, getSessionCookieName, type SessionPayload } from "@/lib/auth/session";

const password = "Correct-Horse-2026!";
const hash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
let clientNumber = 0;
function account(mustChangePassword = false) {
  return { id: randomUUID(), username: "operator", status: "ACTIVE", passwordHash: hash, sessionEpoch: 4, mustChangePassword,
    currentTeamId: null, teamMembership: null, roles: [{ role: { key: "admin" } }], twoFactorEnabled: true, twoFactorSecret: seed, twoFactorRecoveryCodes: [] as string[] };
}
function payload(row: ReturnType<typeof account>): SessionPayload {
  return { userId: row.id, username: row.username, mustChangePassword: row.mustChangePassword, roles: ["admin"], currentTeamId: null };
}
const post = (path: string, body?: unknown, cookie = "vps-locale=en") => new Request(`http://localhost${path}`, {
  method: "POST", headers: { cookie, accept: "application/json", "content-type": "application/json", "x-forwarded-for": `192.0.2.${clientNumber}` }, body: JSON.stringify(body),
});
beforeEach(() => {
  vi.resetAllMocks();
  clientNumber++; vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  io.jar.clear(); io.jar.set("vps-locale", "en");
  io.db.setting.findUnique.mockResolvedValue(null);
  io.db.setting.findMany.mockResolvedValue([]);
  io.db.revokedSession.findUnique.mockResolvedValue(null);
  io.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
    if (!parts.join("?").includes('AS "roleKeys"')) return [];
    const row: ReturnType<typeof account> | null = await io.db.user.findUnique();
    if (!row) return [];
    return Promise.all((JSON.parse(inputs) as [string, string | null, string][]).map(async ([, selectedTeamId, sid]) => ({ ...row,
      roleKeys: row.roles.map(({ role }) => role.key), selectedTeamId, memberTeamId: null, identityPermissions: null,
      revoked: !!await io.db.revokedSession.findUnique({ where: { sid } }) })));
  });
  io.db.role.findUnique.mockResolvedValue({ id: "admin-role" });
  io.audit.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("S1-P2-4: recheck the sign-in after hashing and on every creation attempt", () => {
  it.each(["signed-out", "expired", "retry"])("does not commit an admin for an actor whose sign-in ended (%s)", async mode => {
    const row = account(); io.db.user.findUnique.mockResolvedValue(row);
    io.jar.set(getSessionCookieName(), await createSessionToken(payload(row), { ttlSeconds: 60 }));
    const tx = { $queryRaw: vi.fn().mockResolvedValue([row]), revokedSession: { findUnique: vi.fn() },
      user: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "new" }) }, role: io.db.role };
    let checks = 0;
    io.db.$transaction.mockImplementation(async run => {
      if (mode === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      tx.revokedSession.findUnique.mockResolvedValue(mode === "signed-out" || checks ? { sid: "revoked" } : null);
      checks++;
      const result = await run(tx);
      if (mode === "retry" && checks === 1) throw new Prisma.PrismaClientKnownRequestError("serialization", { code: "P2034", clientVersion: "test" });
      return result;
    });
    const res = await createUser(post("/api/users", { username: "new-admin", password, account: { type: "admin" } }));
    expect(res.status).toBe(401);
    expect(checks).toBe(mode === "retry" ? 2 : 1);
    expect(tx.user.create).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0); // only the rolled-back first attempt
    if (mode !== "expired") expect(tx.$queryRaw).toHaveBeenCalledBefore(tx.revokedSession.findUnique);
    expect(io.audit).not.toHaveBeenCalled();
  });
});
