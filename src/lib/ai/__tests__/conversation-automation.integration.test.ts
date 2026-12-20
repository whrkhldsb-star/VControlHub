// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { decideAiAutoExecution, resolveEffectiveAutomationMode } from "../execution-mode";
import { createConversation, listConversations, updateConversation } from "../service-crud";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("conversation automation grants", () => {
  const owner = randomUUID();
  const session = { userId: owner, roles: ["admin" as const], currentTeamId: owner };
  const first = randomUUID();
  const second = randomUUID();
  const input = { providerId: owner, model: "fixture", hostingEnabled: true };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: owner, name: owner, slug: owner } });
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "fixture" } });
    await prisma.aiProvider.create({ data: { id: owner, name: owner, createdBy: owner, apiKey: "" } });
    await prisma.server.createMany({
      data: [first, second].map((id) => ({ id, name: id, host: "127.0.0.1", username: "fixture", teamId: owner })),
    });
  });
  afterAll(async () => {
    await prisma.server.deleteMany({ where: { teamId: owner } });
    await prisma.user.deleteMany({ where: { id: owner } });
    await prisma.team.deleteMany({ where: { id: owner } });
  });

  async function decision(id: string, targetServerId: string) {
    const row = await prisma.aiConversation.findUniqueOrThrow({ where: { id } });
    const { effectiveMode } = resolveEffectiveAutomationMode({
      session, policies: DEFAULT_APPROVAL_POLICIES, requestedMode: row.automationMode, expiresAt: row.automationModeExpiresAt,
    });
    return decideAiAutoExecution({
      effectiveMode, policies: DEFAULT_APPROVAL_POLICIES, pinnedServerIds: row.pinnedServerIds,
      targetServerId, actionType: "execute_command", effectiveRisk: "medium", denylisted: false,
      submitterMayExecute: true, hasSelectedCustomer: true, mutatingStepsThisTurn: 0,
    });
  }

  const restricted = { ...session, roles: ["operator" as const] };
  const storedPins = async (id: string) => (await prisma.aiConversation.findUniqueOrThrow({ where: { id } })).pinnedServerIds;

  it("names only readable pins, while the stored grant stays bound to every original target", async () => {
    const server = await prisma.server.create({
      data: { name: "archive", host: "127.0.0.1", username: "fixture", teamId: owner },
    });
    const { id } = await createConversation({ ...input, pinnedServerIds: [server.id, first], automationMode: "AUTO" }, restricted);
    const listed = async () => (await listConversations(restricted)).find((row) => row.id === id);
    expect(await listed()).toMatchObject({ pinnedServerNames: ["archive", first] });
    await prisma.userServerAccess.create({ data: { serverId: server.id, userId: owner } });
    expect(await listed()).toMatchObject({ pinnedServerIds: [first], pinnedServerNames: [first] });
    // Saving anything but a grant keeps the hidden pin.
    await updateConversation(id, restricted, { systemPrompt: "Check disk" });
    expect(await storedPins(id)).toEqual([server.id, first]);
    expect((await decision(id, second)).autoRun).toBe(false);
    await updateConversation(id, restricted, { pinnedServerIds: [] });
    expect((await decision(id, second)).autoRun).toBe(false);
  });

  it("grants over the pins the viewer can still read and drops one that became unreadable", async () => {
    const hidden = await prisma.server.create({
      data: { name: "hidden", host: "127.0.0.1", username: "fixture", teamId: owner },
    });
    const { id } = await createConversation({ ...input, pinnedServerIds: [hidden.id, first] }, restricted);
    await prisma.userServerAccess.create({ data: { serverId: hidden.id, userId: owner } });
    // A tab that still shows the revoked pin did not review the scope as it is now.
    await expect(updateConversation(id, restricted, { automationMode: "AUTO", expectedPinnedServerIds: [hidden.id, first] }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    const granted = await updateConversation(id, restricted, { automationMode: "AUTO", expectedPinnedServerIds: [first] });
    expect(granted).toMatchObject({ automationMode: "AUTO", pinnedServerIds: [first] });
    expect(await storedPins(id)).toEqual([first]);
    expect((await decision(id, first)).autoRun).toBe(true);
    expect(await decision(id, hidden.id)).toEqual({ autoRun: false, reason: "target_outside_pinned_servers" });
  });

  it("grants and renews Full auto again after the only pinned server was deleted", async () => {
    const gone = await prisma.server.create({
      data: { name: "web-2", host: "127.0.0.1", username: "fixture", teamId: owner },
    });
    const { id } = await createConversation({ ...input, pinnedServerIds: [gone.id] }, session);
    await prisma.server.delete({ where: { id: gone.id } });
    expect((await listConversations(session)).find((row) => row.id === id)).toMatchObject({ pinnedServerIds: [] });
    // The switcher shows no pin and the Full auto dialog describes the unpinned scope: that is what is granted.
    const granted = await updateConversation(id, session, { automationMode: "FULL_AUTO", expectedPinnedServerIds: [] });
    expect(granted).toMatchObject({ automationMode: "FULL_AUTO", pinnedServerIds: [] });
    expect(await storedPins(id)).toEqual([]);
    const renewed = await updateConversation(id, session, { automationMode: "FULL_AUTO", expectedPinnedServerIds: [] });
    expect(renewed.automationModeExpiresAt!.getTime()).toBeGreaterThanOrEqual(granted.automationModeExpiresAt!.getTime());
    expect((await decision(id, first)).autoRun).toBe(true);
  });

  for (const automationMode of ["AUTO", "FULL_AUTO"] as const) {
    it(`saving tools off revokes ${automationMode} even after tools are enabled again`, async () => {
      const { id } = await createConversation({ ...input, automationMode }, session);
      expect((await decision(id, first)).autoRun).toBe(true);
      const disabled = await updateConversation(id, session, { hostingEnabled: false });
      expect(await decision(id, first)).toEqual({ autoRun: false, reason: "mode_requires_confirm" });
      expect(disabled).toMatchObject({ hostingEnabled: false, automationModeExpiresAt: null });
      await updateConversation(id, session, { systemPrompt: "Inspect only" });
      await updateConversation(id, session, { hostingEnabled: true });
      expect((await decision(id, first)).autoRun).toBe(false);
    });

    it(`enabling tools on a legacy disabled conversation cannot reactivate ${automationMode}`, async () => {
      const { id } = await createConversation({ ...input, automationMode }, session);
      await prisma.aiConversation.update({ where: { id }, data: { hostingEnabled: false } });
      await updateConversation(id, session, { hostingEnabled: true, systemPrompt: "Check disk" });
      expect(await decision(id, first)).toEqual({ autoRun: false, reason: "mode_requires_confirm" });
      await updateConversation(id, session, { automationMode, expectedPinnedServerIds: [] });
      expect((await decision(id, first)).autoRun).toBe(true);
    });

    it.each([
      ["unpinning the last server", []],
      ["adding another server", [first, second]],
      ["replacing the server", [second]],
    ] as const)(`${automationMode} ends when %s`, async (_, pins) => {
      const { id } = await createConversation({ ...input, pinnedServerIds: [first], automationMode }, session);
      expect((await decision(id, first)).autoRun).toBe(true);
      expect((await decision(id, second)).autoRun).toBe(false);
      const updated = await updateConversation(id, session, { pinnedServerIds: [...pins] });
      expect(await decision(id, second)).toEqual({ autoRun: false, reason: "mode_requires_confirm" });
      expect(updated).toMatchObject({ automationMode: "ASSISTED", automationModeExpiresAt: null, pinnedServerIds: pins });
      await updateConversation(id, session, { automationMode });
      expect((await decision(id, second)).autoRun).toBe(true);
    });

    it(`keeps ${automationMode} and its original expiry only within a narrower set`, async () => {
      const { id, automationModeExpiresAt } = await createConversation({ ...input, automationMode }, session);
      for (const pins of [[first, second], [second, first, first], [first]]) {
        const updated = await updateConversation(id, session, { pinnedServerIds: pins });
        expect(updated).toMatchObject({ automationMode, automationModeExpiresAt });
        expect((await decision(id, first)).autoRun).toBe(true);
      }
      expect(await decision(id, second)).toEqual({ autoRun: false, reason: "target_outside_pinned_servers" });
      await updateConversation(id, session, { pinnedServerIds: [first, second], automationMode });
      expect((await decision(id, first)).autoRun).toBe(false);
    });

    it(`rejects a stale ${automationMode} grant if another tab removed the pin`, async () => {
      const { id } = await createConversation({ ...input, pinnedServerIds: [first] }, session);
      await updateConversation(id, session, { pinnedServerIds: [] });
      await expect(updateConversation(id, session, { automationMode, expectedPinnedServerIds: [first] }))
        .rejects.toMatchObject({ code: "CONFLICT" });
      expect((await decision(id, second)).autoRun).toBe(false);
    });
  }
});
