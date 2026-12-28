// @vitest-environment node
// Uses only a disposable audit database. All SSH/Agent transports are mocked.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ ssh: vi.fn() }));
vi.mock("@/lib/command/service-ssh", () => ({
  executeCommandOverSsh: state.ssh,
  getCommandRuntimeConfigValues: async () => ({ executionTimeoutMs: 1000, outputLimitBytes: 4096 }),
  setPasswordExecutorMode: vi.fn(), shouldUseSsh2PasswordExecutor: () => false,
}));
vi.mock("../agent-dispatch", () => ({ executeCommandWithAgent: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditSystemAction: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: async () => undefined }));
vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({ decryptServerPassword: (v: string) => v, decryptSshPrivateKey: (v: string) => v }));

import { prisma } from "@/lib/db";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { syncBuiltinIdentityTemplates } from "@/lib/auth/identity-template-service";
import { approvalEndpointSelect, approvalReceiptId } from "../approval-identity";
import { COMMAND_WORKER_ID, executeTargets } from "../service-execution";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("queued command execution revocation", () => {
  const created: Array<{ user: string; team: string; server: string; request: string }> = [];
  // CI prepares this database with `prisma db push` (no migrations, no seed), so the built-in
  // templates that memberships reference must be created here, as the deploy seed does.
  beforeAll(async () => { await syncBuiltinIdentityTemplates(); });
  afterEach(async () => {
    const fixtures = created.splice(0);
    await prisma.commandRequest.deleteMany({ where: { id: { in: fixtures.map(row => row.request) } } });
    await prisma.server.deleteMany({ where: { id: { in: fixtures.map(row => row.server) } } });
    await prisma.user.deleteMany({ where: { id: { in: fixtures.map(row => row.user) } } });
    await prisma.team.deleteMany({ where: { id: { in: fixtures.map(row => row.team) } } });
    state.ssh.mockClear();
  });

  it.each([
    "disabled-user", "removed-membership", "disabled-node", "revoked-token", "expired-token", "missing-token", "changed-token-owner",
  ])("refuses dispatch after %s", async (revocation) => {
    assertDisposableTestDatabase();
    const prefix = `vch-authz-audit-${randomUUID()}`;
    const fixture = { user: prefix, team: prefix, server: prefix, request: prefix };
    created.push(fixture);
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false, currentTeamId: prefix,
      teamMembership: { create: { teamId: prefix, identityTemplateId: "identity:customer_admin" } } } });
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "192.0.2.5", username: "audit", tags: [], teamId: prefix, connectionType: "PASSWORD", password: "audit-only", hostKeySha256: "SHA256:audit-only" } });
    const tokenBacked = revocation.includes("token");
    const policyEvidence = tokenBacked ? { apiToken: { id: prefix, approvalMode: "high_risk" } } : undefined;
    if (tokenBacked) {
      await prisma.apiToken.create({ data: {
        id: prefix, name: prefix, tokenHash: prefix, tokenPrefix: "audit", tokenSuffix: "audit",
        createdBy: prefix, teamId: prefix, scopes: ["command:create", "command:execute"],
      } });
      expect(await assertRequesterMayExecuteCommand(prefix, prefix, prefix, { policyEvidence, riskLevel: "low" })).toEqual({ ok: true });
    }
    await prisma.commandRequest.create({ data: { id: prefix, title: "Audit harmless command", command: "printf audit", requesterId: prefix, teamId: prefix, initiatedByType: "USER",
      origin: tokenBacked ? "API" : "USER_UI", policyEvidence, riskLevel: "low", status: "RUNNING", workerId: COMMAND_WORKER_ID,
      targets: { create: { id: prefix, serverId: prefix, status: "APPROVED" } } } });
    expect(await assertRequesterMayExecuteCommand(prefix, prefix)).toEqual({ ok: true });
    if (revocation === "disabled-user") await prisma.user.update({ where: { id: prefix }, data: { status: "DISABLED" } });
    if (revocation === "removed-membership") await prisma.teamMember.delete({ where: { userId: prefix } });
    if (revocation === "disabled-node") await prisma.server.update({ where: { id: prefix }, data: { enabled: false } });
    if (revocation === "revoked-token") await prisma.apiToken.update({ where: { id: prefix }, data: { revokedAt: new Date() } });
    if (revocation === "expired-token") await prisma.apiToken.update({ where: { id: prefix }, data: { expiresAt: new Date(0) } });
    if (revocation === "missing-token") await prisma.apiToken.delete({ where: { id: prefix } });
    if (revocation === "changed-token-owner") {
      const replacement = prefix + "-replacement";
      created.push({ ...fixture, user: replacement });
      await prisma.user.create({ data: { id: replacement, username: replacement, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false,
        currentTeamId: prefix, teamMembership: { create: { teamId: prefix, identityTemplateId: "identity:customer_admin" } } } });
      await prisma.apiToken.update({ where: { id: prefix }, data: { createdBy: replacement } });
    }
    expect((await assertRequesterMayExecuteCommand(prefix, prefix, prefix, { policyEvidence, riskLevel: "low" })).ok).toBe(false);
    state.ssh.mockResolvedValue({ stdout: "audit", stderr: "", exitCode: 0 });
    await executeTargets(prefix, undefined, 0);
    expect(state.ssh).not.toHaveBeenCalled();
    expect(await prisma.commandTarget.findUnique({ where: { id: prefix }, select: { status: true, skipReason: true } })).toEqual({ status: "FAILED", skipReason: "AUTHORIZATION_REVOKED" });
    expect(await prisma.commandRequest.findUnique({ where: { id: prefix }, select: { haltReason: true } })).toEqual({ haltReason: "AUTHORIZATION_REVOKED" });
  });

  it("dispatches only on the approval receipt this release writes, not on the forms earlier releases wrote", async () => {
    assertDisposableTestDatabase();
    const prefix = `w4leftover-receipt-${randomUUID()}`;
    const earlier = `${prefix}-earlier`, unversioned = `${prefix}-unversioned`, current = `${prefix}-current`;
    for (const request of [earlier, unversioned, current]) created.push({ user: prefix, team: prefix, server: prefix, request });
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false, currentTeamId: prefix,
      teamMembership: { create: { teamId: prefix, identityTemplateId: "identity:customer_admin" } } } });
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "192.0.2.8", username: "audit", tags: [], teamId: prefix, connectionType: "PASSWORD", password: "audit-only", hostKeySha256: "SHA256:audit-only" } });
    const endpoint = await prisma.server.findUniqueOrThrow({ where: { id: prefix }, select: approvalEndpointSelect });
    const identity = (target: string) => [target, endpoint.host, endpoint.port, endpoint.username, endpoint.hostKeySha256,
      endpoint.managementMode, endpoint.agentTokenHash, endpoint.teamId, endpoint.operatingSystem, endpoint.connectionType];
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    // Releases before 2026-12-03 filed the endpoint without its key binding, then key-bound without a version.
    const receipts = { [earlier]: "approval-" + hash(identity(earlier)), [unversioned]: "approval-" + hash([...identity(unversioned), null]),
      [current]: approvalReceiptId(current, endpoint) };
    for (const [request, receipt] of Object.entries(receipts)) {
      await prisma.commandRequest.create({ data: { id: request, title: "Audit harmless command", command: "printf audit", requesterId: prefix, teamId: prefix, initiatedByType: "USER", origin: "USER_UI",
        status: "RUNNING", workerId: COMMAND_WORKER_ID, targets: { create: { id: request, serverId: prefix, status: "APPROVED" } },
        executionLogs: { create: { id: receipt, serverId: prefix, summary: "approved endpoint" } } } });
    }
    state.ssh.mockResolvedValue({ stdout: "audit", stderr: "", exitCode: 0 });
    for (const request of [earlier, unversioned]) {
      await executeTargets(request, undefined, 0);
      expect(await prisma.commandTarget.findUnique({ where: { id: request }, select: { status: true } })).toEqual({ status: "FAILED" });
    }
    expect(state.ssh).not.toHaveBeenCalled();
    await executeTargets(current, undefined, 0);
    expect(state.ssh).toHaveBeenCalledTimes(1);
  });

  it("judges an administrator's command by the command's customer, not the one selected in the console now", async () => {
    const prefix = `vch-authz-admin-${randomUUID()}`;
    const [teamA, teamB] = [`${prefix}-a`, `${prefix}-b`];
    const fixtureA = { user: prefix, team: teamA, server: prefix, request: prefix };
    created.push(fixtureA, { user: prefix, team: teamB, server: `${prefix}-none`, request: `${prefix}-none` });
    const adminRole = await prisma.role.upsert({ where: { key: "admin" }, update: {}, create: { key: "admin", name: "admin" } });
    await prisma.team.createMany({ data: [{ id: teamA, slug: teamA, name: teamA }, { id: teamB, slug: teamB, name: teamB }] });
    // The administrator queued work for customer A, then switched the console to B.
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false, currentTeamId: teamB,
      roles: { create: { roleId: adminRole.id } } } });
    await prisma.server.create({ data: { id: prefix, name: prefix, host: "192.0.2.6", username: "audit", tags: [], teamId: teamA, connectionType: "PASSWORD", password: "audit-only", hostKeySha256: "SHA256:audit-only" } });
    await prisma.server.create({ data: { id: `${prefix}-none`, name: `${prefix}-none`, host: "192.0.2.7", username: "audit", tags: [], teamId: null, connectionType: "PASSWORD", password: "audit-only", hostKeySha256: "SHA256:audit-only" } });

    expect(await assertRequesterMayExecuteCommand(prefix, teamA, prefix)).toEqual({ ok: true });
    // A job without a customer runs across all customers for an administrator.
    expect(await assertRequesterMayExecuteCommand(prefix, null, `${prefix}-none`)).toEqual({ ok: true });
    // The command's customer still bounds it: A's command cannot reach a server outside A.
    expect((await assertRequesterMayExecuteCommand(prefix, teamA, `${prefix}-none`)).ok).toBe(false);
  });
});
