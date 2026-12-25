// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { customerSession, platformSession, routeSession } from "@/test/route-session-mock";

vi.mock("@/lib/auth/api-session", async () => (await import("@/test/route-session-mock")).apiSessionModule);

import { DELETE } from "@/app/api/settings/approval-overrides/[id]/route";
import { POST as resolve } from "@/app/api/settings/approval-overrides/resolve/route";
import { GET, POST } from "@/app/api/settings/approval-overrides/route";
import { ALL_PERMISSIONS } from "@/lib/auth/rbac";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const TAG = "pci";

async function call(handler: () => Promise<Response>) {
  const response = await handler();
  return { status: response.status, body: await response.json() };
}
const send = (method: string, body: object, path = "") =>
  new Request(`http://localhost/api/settings/approval-overrides${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const create = (body: object) => call(() => POST(send("POST", body)));
const remove = (id: string, expectedVersion: number) => call(() => DELETE(send("DELETE", { expectedVersion }, `/${id}`), { params: Promise.resolve({ id }) }));

describe.runIf(process.env.RUN_DATABASE_INTEGRATION_TESTS === "1")("rules that change who must approve a command", () => {
  const id = randomUUID();
  const mine = `mine-${id}`, other = `other-${id}`, archived = `archived-${id}`;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: "u_admin", username: "admin", passwordHash: "unused" } });
    await prisma.team.createMany({ data: [
      { id: mine, slug: mine, name: "Mine" }, { id: other, slug: other, name: "Other" }, { id: archived, slug: archived, name: "Archived", deletedAt: new Date() },
    ] });
    await prisma.server.createMany({ data: [mine, other].map((teamId) => ({ id: teamId, teamId, name: teamId, host: `${teamId}.invalid`, username: "root", tags: [], policyTags: [TAG] })) });
  });
  beforeEach(async () => {
    await prisma.approvalPolicyOverride.deleteMany();
    routeSession.current = platformSession();
  });

  /** What applies to a command on this customer's server, as the settings page's own preview says. */
  const commandPolicy = async (serverId: string) => {
    const { body } = await call(() => resolve(send("POST", { serverIds: [serverId] }, "/resolve")));
    return body.policies.commandApprovalPolicy as string;
  };

  it("holds for the customer it was made for, until it is deleted", async () => {
    const before = await commandPolicy(mine);
    const made = await create({ teamId: mine, commandApprovalPolicy: before === "always" ? "never" : "always" });
    expect(made).toMatchObject({ status: 201, body: { override: { teamId: mine, teamName: "Mine", version: 1 } } });
    expect(await commandPolicy(mine)).not.toBe(before);
    expect(await commandPolicy(other)).toBe(before);

    const rule = made.body.override.id as string;
    expect((await remove(rule, 2)).status).toBe(409);
    expect(await commandPolicy(mine)).not.toBe(before);
    expect((await remove(rule, 1)).status).toBe(200);
    expect(await commandPolicy(mine)).toBe(before);
    expect((await remove(rule, 1)).status).toBe(404);
    expect(await prisma.auditLog.findMany({ where: { action: { startsWith: "settings.approval_override." } }, orderBy: { createdAt: "asc" }, select: { action: true, actorId: true } }))
      .toEqual([{ action: "settings.approval_override.create", actorId: "u_admin" }, { action: "settings.approval_override.delete", actorId: "u_admin" }]);
  });

  it("is written and read by platform administrators only", async () => {
    const made = await create({ teamId: mine, commandApprovalPolicy: "always" });
    // Rights a customer's identity template cannot give, even if somebody wrote them into one.
    routeSession.current = customerSession(["user:manage", "team:manage", "ai:ops:manage"], { currentTeamId: mine });
    expect((await create({ teamId: other, commandApprovalPolicy: "never" })).status).toBe(403);
    expect((await remove(made.body.override.id, 1)).status).toBe(403);
    expect((await call(() => GET(new Request("http://localhost/api/settings/approval-overrides")))).status).toBe(403);
    expect((await call(() => resolve(send("POST", { serverIds: [mine] }, "/resolve")))).status).toBe(403);
    expect(await prisma.approvalPolicyOverride.count()).toBe(1);
  });

  it("touches the limits of the assistant only for somebody who may manage them", async () => {
    const limit = { teamId: mine, aiMaxAutomationMode: "confirm" };
    const made = await create(limit);
    expect(made.status).toBe(201);
    routeSession.current = platformSession({ permissions: ALL_PERMISSIONS.filter((permission) => permission !== "ai:ops:manage") });
    expect((await create({ ...limit, teamId: other })).status).toBe(403);
    expect((await create({ teamId: other, aiFullAutoAllowCritical: false })).status).toBe(403);
    expect((await remove(made.body.override.id, 1)).status).toBe(403);
    expect((await create({ teamId: other, commandApprovalPolicy: "always" })).status).toBe(201);
  });

  it("refuses a second rule for the same servers, and a customer that is gone", async () => {
    expect((await create({ teamId: mine, serverTag: TAG, commandApprovalPolicy: "always" })).status).toBe(201);
    expect((await create({ teamId: mine, serverTag: TAG, commandApprovalPolicy: "never" })).status).toBe(409);
    expect((await create({ teamId: mine, commandApprovalPolicy: "never" })).status).toBe(201);
    expect(await create({ teamId: archived, commandApprovalPolicy: "always" })).toMatchObject({ status: 400, body: { message: expect.stringContaining("archived") } });
    expect((await create({ commandApprovalPolicy: "never" })).status).toBe(400);
  });

  it("does not let a tag across all customers ease the approval of deployments", async () => {
    await prisma.setting.upsert({ where: { key: "deploy.approvalPolicy" }, create: { key: "deploy.approvalPolicy", value: "always" }, update: { value: "always" } });
    expect(await create({ serverTag: TAG, deployApprovalPolicy: "never" })).toMatchObject({ status: 400, body: { details: { code: "tag_no_deploy_relax" } } });
    expect((await create({ teamId: mine, serverTag: TAG, deployApprovalPolicy: "never" })).status).toBe(201);
  });
});
