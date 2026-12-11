// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";
import { checkBudgetAlerts } from "@/lib/cost/service";
import { POST } from "../route";
import { PATCH, DELETE } from "../[id]/route";
import { POST as check } from "../check/route";

const auth = vi.hoisted(() => ({ currentTeamId: null as string | null, roles: ["admin"], userId: "" }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session: auth }) }));
vi.mock("@/lib/cost/service", async (original) => ({ ...await original<typeof import("@/lib/cost/service")>(), checkBudgetAlerts: vi.fn() }));
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("budget intent through the real guard and PostgreSQL", () => {
  const a = randomUUID(), b = randomUUID();
  const name = `scope-${a}`, payload = JSON.stringify({ name, category: "vps", limitAmount: "100" });
  function request(method: string, expected?: string | null, body?: string) {
    return new Request("http://local/api/cost/budgets", { method, headers: { "content-type": "application/json", cookie: "vps-locale=en",
      ...(expected !== undefined && { [EXPECTED_TEAM_HEADER]: encodeExpectedTeam(expected) }) }, body });
  }
  beforeAll(async () => {
    auth.userId = randomUUID();
    await prisma.team.createMany({ data: [a, b].map(id => ({ id, name: id, slug: id })) });
    await prisma.user.create({ data: { id: auth.userId, username: auth.userId, passwordHash: "fixture" } });
  });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: auth.userId } });
    await prisma.costBudget.deleteMany({ where: { name: { startsWith: name } } });
    await prisma.user.deleteMany({ where: { id: auth.userId } });
    await prisma.team.deleteMany({ where: { id: { in: [a, b] } } });
  });
  it("refuses stale create, edit, delete and alert check before parsing or mutating", async () => {
    auth.currentTeamId = a;
    const created = await POST(request("POST", a, payload));
    expect(created.status).toBe(200);
    const { budget } = await created.json();
    const params = { params: Promise.resolve({ id: budget.id }) };
    expect(await prisma.costBudget.findUnique({ where: { id: budget.id } })).toMatchObject({ teamId: a, name });
    const audits = await prisma.auditLog.count({ where: { actorId: auth.userId } });
    auth.currentTeamId = b;
    for (const response of [await POST(request("POST", a, payload)), await POST(request("POST", null, "{")),
      await PATCH(request("PATCH", a, "{"), params), await DELETE(request("DELETE", a), params), await check(request("POST", a))]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "CONFLICT", message: expect.stringContaining("selected customer changed") });
    }
    expect(await prisma.costBudget.count({ where: { name } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { actorId: auth.userId } })).toBe(audits);
    auth.currentTeamId = a;
    expect((await PATCH(request("PATCH", a, JSON.stringify({ name: name + " edited" })), params)).status).toBe(200);
    expect(await prisma.costBudget.findUnique({ where: { id: budget.id } })).toMatchObject({ teamId: a, name: name + " edited" });
    expect((await DELETE(request("DELETE", a), params)).status).toBe(200);
  });
  it("accepts explicit All and still supports a legacy client without the header", async () => {
    auth.currentTeamId = null;
    expect((await POST(request("POST", a, payload))).status).toBe(409);
    expect((await check(request("POST", "__ALL__"))).status).toBe(409);
    expect(checkBudgetAlerts).not.toHaveBeenCalled();
    expect((await POST(request("POST", null, payload))).status).toBe(403);
    expect(await prisma.costBudget.count({ where: { name } })).toBe(0);
    vi.mocked(checkBudgetAlerts).mockResolvedValueOnce({ checked: 0, triggered: 0, notificationsSent: 0, duplicatesSkipped: 0, budgets: [] });
    expect((await check(request("POST", null))).status).toBe(200);
    expect(checkBudgetAlerts).toHaveBeenCalledExactlyOnceWith(expect.any(Date), expect.objectContaining({ currentTeamId: null }));
    auth.currentTeamId = b;
    expect((await POST(request("POST", undefined, payload))).status).toBe(200);
    expect(await prisma.costBudget.count({ where: { name, teamId: b } })).toBe(1);
  });
});
