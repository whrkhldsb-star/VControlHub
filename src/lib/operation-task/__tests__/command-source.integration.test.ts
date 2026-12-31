// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { listOperationTaskResult } from "../service";

/**
 * "What did my AI agent do last night?": the commands an agent filed through an API token are found in the task
 * centre by their source and by the token's name, counted and paged in the database within the reader's customer,
 * and a reader who may not read a command's text does not learn it that way. Real PostgreSQL.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("tasks by where they came from", () => {
  const prefix = `cmd-source-${randomUUID()}`;
  const [teamA, teamB, owner, manager] = ["a", "b", "owner", "manager"].map((part) => `${prefix}-${part}`) as [string, string, string, string];
  const session = (userId: string, roles: SessionPayload["roles"]): SessionPayload => ({
    userId, username: userId, roles, mustChangePassword: false, currentTeamId: teamA,
    permissions: ["task:read", "command:read", "server:read"],
  });
  const requester = session(owner, []);
  // A platform administrator looking at customer A: sees the customer's tasks, but without command:approve a
  // command's text only of what they filed.
  const customerManager = session(manager, ["admin"]);
  const base = Date.parse("2026-12-22T22:00:00Z");
  const evidence = (name: string) => ({ apiToken: { id: `${prefix}-token`, name, tokenPrefix: "whr_Rh0o", tokenSuffix: "cPEM14" } });
  const secretCommand = "cat /srv/night-plan.txt";

  beforeAll(async () => {
    assertDisposableTestDatabase();
    for (const id of [teamA, teamB]) await prisma.team.create({ data: { id, slug: id, name: id } });
    for (const id of [owner, manager]) await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login-hash" } });
    const command = (id: string, minutes: number, data: Record<string, unknown>) => prisma.commandRequest.create({ data: {
      id: `${prefix}-${id}`, title: `${prefix} ${id}`, command: "uptime", requesterId: owner, teamId: teamA,
      initiatedByType: "USER", origin: "USER_UI", status: "COMPLETED", createdAt: new Date(base + minutes * 60_000), ...data,
    } });
    // Last night's agent: two commands through its token, the first titled by its command.
    await command("agent-1", 0, { origin: "API", policyEvidence: evidence("Nightly Agent"), title: secretCommand, command: secretCommand });
    await command("agent-2", 1, { origin: "API", policyEvidence: { apiToken: { ...evidence("Nightly Agent").apiToken, id: `${prefix}-token-2` } }, status: "FAILED" });
    await command("assistant", 2, { origin: "AI_CHAT", initiatedByType: "ASSISTANT" });
    for (const [dispatchOrder, name] of ["a-web", "b-web", "c-web", "d-db", "off-limits"].entries()) {
      await prisma.commandTarget.create({ data: {
        commandRequest: { connect: { id: `${prefix}-agent-2` } },
        dispatchOrder, status: dispatchOrder < 3 ? "FAILED" : "COMPLETED",
        server: { create: {
          name, teamId: teamA, host: "target.invalid", username: "fixture",
          ...(name === "off-limits" && { userAccess: { create: { userId: owner, canRead: false } } }),
        } },
      } });
    }
    // The same token's name in another customer.
    await command("elsewhere", 3, { origin: "API", policyEvidence: evidence("Nightly Agent"), teamId: teamB });
    // Then a busy morning by hand: more than a page.
    for (let index = 0; index < 5; index += 1) await command(`by-hand-${index}`, 10 + index, {});
    await prisma.job.create({ data: {
      id: `${prefix}-backup`, type: "backup.create", title: "backup", payload: {}, status: "COMPLETED", createdBy: owner, teamId: teamA,
      createdAt: new Date(base + 30 * 60_000),
    } });
  });

  const ids = (tasks: Array<{ sourceId: string }>) => tasks.map((task) => task.sourceId.replace(`${prefix}-`, ""));

  it("matches an exact token receipt before limiting and counting, even with identical names in two customers", async () => {
    const result = await listOperationTaskResult({ apiTokenId: `${prefix}-token`, limit: 1 }, customerManager);
    expect(ids(result.tasks)).toEqual(["agent-1"]);
    expect(result.counts.all).toBe(1);
    expect(result.counts.failed).toBe(0);
    expect((await listOperationTaskResult({ apiTokenId: "missing" }, requester)).tasks).toEqual([]);
  });

  it("[B4] lists and counts only what came through API tokens, in the reader's customer, behind a page of newer work", async () => {
    const newest = await listOperationTaskResult({ limit: 3 }, customerManager);
    expect(ids(newest.tasks)).not.toContain("agent-1");

    const api = await listOperationTaskResult({ limit: 3, origin: "API" }, customerManager);
    expect(ids(api.tasks)).toEqual(["agent-2", "agent-1"]);
    expect(api.counts).toEqual({ all: 2, running: 0, awaitingApproval: 0, failed: 1, rejected: 0 });

    const assistant = await listOperationTaskResult({ limit: 3, origin: "AI_CHAT", sort: "attention" }, customerManager);
    expect(ids(assistant.tasks)).toEqual(["assistant"]);
    expect(assistant.counts.all).toBe(1);
  });

  it("[B4] leaves out the kinds of task that have no source", async () => {
    const byHand = await listOperationTaskResult({ limit: 50, origin: "USER_UI" }, requester);
    expect(ids(byHand.tasks).sort()).toEqual(["by-hand-0", "by-hand-1", "by-hand-2", "by-hand-3", "by-hand-4"]);
    expect(byHand.counts.all).toBe(5);
    expect(ids((await listOperationTaskResult({ limit: 50 }, requester)).tasks)).toContain("backup");
  });

  it("finds a visible target outside the first three and keeps the other failures in the summary", async () => {
    const lookup = async (q: string, reader = requester) => (await listOperationTaskResult({ q, limit: 1 }, reader)).tasks;
    const [task] = await lookup(" D-DB ");
    expect(task?.sourceId).toBe(`${prefix}-agent-2`);
    expect(task?.targetEvidence?.map(target => target.label)).toEqual(["a-web", "b-web", "d-db"]);
    expect(task?.targetSummary).toMatchObject({ total: 4, failed: 3, completed: 1 });
    expect(await lookup("off-limits")).toEqual([]);
    expect(await lookup("d-db", customerManager)).toEqual([]);
    expect(await lookup("d-db", { ...requester, permissions: ["task:read", "command:read"] })).toEqual([]);
  });

  it("[B4] finds a task by the name of the token it came through, and names the token on the row", async () => {
    const found = await listOperationTaskResult({ limit: 10, q: "nightly agent" }, requester);
    expect(ids(found.tasks)).toEqual(["agent-2", "agent-1"]);
    expect(found.tasks[0]).toMatchObject({ origin: "API", apiToken: { name: "Nightly Agent", hint: "whr_Rh0o…cPEM14" } });
  });

  it("[B4] lets a reader who may not read a command's text find it by its token, without learning the text", async () => {
    const found = await listOperationTaskResult({ limit: 10, q: "Nightly" }, customerManager);
    expect(ids(found.tasks)).toEqual(["agent-2", "agent-1"]);
    const titled = found.tasks.find((task) => task.sourceId.endsWith("agent-1"));
    expect(titled).toMatchObject({ title: "", titleHidden: true, canInspectCommand: false, logPreview: [] });
    expect(JSON.stringify(found.tasks)).not.toContain("night-plan");

    // Nor by searching for the text itself.
    expect((await listOperationTaskResult({ limit: 10, q: "night-plan" }, customerManager)).tasks).toEqual([]);
    expect(ids((await listOperationTaskResult({ limit: 10, q: "night-plan" }, requester)).tasks)).toEqual(["agent-1"]);
  });
});
