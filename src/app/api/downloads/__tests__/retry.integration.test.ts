// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { customerSession, routeSession } from "@/test/route-session-mock";
import { prisma } from "@/lib/db";
import { directEndpointIdentity } from "@/lib/downloads/direct-identity";
import * as worker from "@/lib/downloads/execution-worker";
import * as capacity from "@/lib/downloads/write-capacity";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { GET, POST } from "../route";

const teamId = randomUUID();
const userId = randomUUID();
const authorId = randomUUID();
vi.mock("@/lib/auth/api-session", async () => (await import("@/test/route-session-mock")).apiSessionModule);
vi.mock("@/lib/i18n/translations", async original => ({
  ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en",
}));

const url = "https://93.184.216.34/private-token/annual report.zip?signature=private-signature";
const targetPath = "/drive/shared/jan & feb";
const endpoint = "https://fixture.invalid/api/downloads";
function retry(retryTaskId: string, extra?: Record<string, unknown>) {
  return POST(new Request(endpoint, { method: "POST", body: JSON.stringify({ retryTaskId, ...extra }) }));
}

async function fixture(agent = false) {
  const id = randomUUID();
  const rootIdentity = "v2:" + "a".repeat(64);
  await prisma.server.create({ data: {
    id, teamId, name: id, host: "fixture.invalid", username: "fixture", password: "fixture",
    managementMode: agent ? "AGENT" : "DIRECT",
  } });
  await prisma.storageNode.create({ data: {
    id, name: id, teamId, driver: agent ? "AGENT" : "SFTP", basePath: "/drive", serverId: agent ? null : id,
  } });
  if (agent) {
    await prisma.agentFileShare.create({ data: { teamId, serverId: id, storageNodeId: id, rootIdentity, writable: true } });
  }
  await prisma.userStorageAccess.create({ data: {
    id, userId, storageNodeId: id, pathPrefix: "shared", canRead: true, canWrite: true,
  } });
  return prisma.downloadTask.create({ data: {
    id: id + "&one", serverId: id, teamId, createdBy: authorId, url, fileName: "data.zip", targetPath,
    status: agent ? "CANCELLED" : "FAILED", progress: "Loading " + url, errorMessage: "Failed " + url,
    isBatch: true, batchUrls: JSON.stringify([url, "https://private-sibling.invalid"]),
    category: "software", maxSpeedKb: 128,
    ...(agent && { agentStorageNodeId: id, agentRootIdentity: rootIdentity, relayMode: true }),
  } });
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("download retries by source id", () => {
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.createMany({ data: [authorId, userId].map(id => ({ id, username: id, passwordHash: "unused" })) });
  });
  beforeEach(() => {
    routeSession.current = customerSession(["storage:read", "storage:write"], { currentTeamId: teamId, userId });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("uses the caller's path convention for new tasks and the stored absolute path for retries", async () => {
    const task = await fixture();
    for (const manageNode of [false, true]) {
      routeSession.current = customerSession(manageNode ? ["storage:read", "storage:write", "storage:manage-node"]
        : ["storage:read", "storage:write"], { currentTeamId: teamId, userId });
      const created = await POST(new Request(endpoint, { method: "POST", body: JSON.stringify({
        serverId: task.serverId, url, targetPath: manageNode ? targetPath : "/shared/jan & feb",
      }) }));
      expect(created.status).toBe(200);
      const { taskId } = await created.json();
      await prisma.downloadTask.update({ where: { id: taskId }, data: { status: "FAILED" } });
      const repeated = await retry(taskId);
      expect(repeated.status).toBe(200);
      const row = await prisma.downloadTask.findUniqueOrThrow({ where: { id: (await repeated.json()).taskId } });
      expect(row.targetPath).toBe(targetPath);
    }
  });

  it("requires both role permissions even for an unrestricted path", async () => {
    const task = await fixture();
    routeSession.current = customerSession(["storage:read"], { currentTeamId: teamId, userId });
    expect((await retry(task.id)).status).toBe(403);
    routeSession.current = customerSession(["storage:write"], { currentTeamId: teamId, userId });
    expect((await retry(task.id)).status).toBe(404);
  });

  it.each([false, true])("reuses one original link, path and drive without exposing the credential (Agent: %s)", async agent => {
    const task = await fixture(agent);
    const result = await retry(task.id);
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body).toMatchObject({ taskId: expect.any(String), count: 1, relayMode: agent });
    expect(JSON.stringify(body)).not.toContain("private-");
    const created = await prisma.downloadTask.findUniqueOrThrow({ where: { id: body.taskId } });
    expect(created).toMatchObject({
      url, serverId: task.serverId, createdBy: userId, teamId, targetPath, fileName: "data.zip",
      category: "software", maxSpeedKb: 128, isBatch: false, batchUrls: null, jobId: expect.any(String),
      directStorageNodeId: agent ? null : task.serverId, agentStorageNodeId: task.agentStorageNodeId,
      agentRootIdentity: task.agentRootIdentity,
    });
    for (const id of [task.id, created.id]) {
      const list = await GET(new Request(endpoint + "?taskId=" + encodeURIComponent(id)));
      const page = await list.json();
      expect(page.tasks).toMatchObject([{ id, url: "", sourceLabel: "https://93.184.216.34", targetPath: "/shared/jan & feb" }]);
      expect(JSON.stringify(page)).not.toMatch(/private-|v2:|\/drive\//);
    }
  });

  it("accepts only the id and reevaluates task status, directory grants and server access", async () => {
    const task = await fixture();
    const { serverId } = task;
    expect((await retry(task.id, { url, targetPath, serverId })).status).toBe(400);
    expect((await retry(task.id, { storageNodeId: serverId })).status).toBe(400);
    await prisma.userServerAccess.create({ data: { serverId, userId, canRead: true, canConnect: false } });
    expect((await retry(task.id)).status).toBe(404);
    await prisma.userServerAccess.delete({ where: { userId_serverId: { userId, serverId } } });
    for (const [canRead, canWrite] of [[true, false], [false, true]] as const) {
      await prisma.userStorageAccess.update({ where: { id: serverId }, data: { canRead, canWrite } });
      expect((await retry(task.id)).status).toBe(404);
    }
    await prisma.userStorageAccess.update({ where: { id: serverId }, data: { canRead: true, canWrite: true } });
    await prisma.downloadTask.update({ where: { id: task.id }, data: { status: "COMPLETED" } });
    expect((await retry(task.id)).status).toBe(404);
    expect(await prisma.downloadTask.count({ where: { serverId } })).toBe(1);
  });

  it("refuses a new Agent root even when it changes after the initial checks", async () => {
    const task = await fixture(true);
    const original = capacity.downloadWriteCapacity;
    vi.spyOn(capacity, "downloadWriteCapacity").mockImplementationOnce(async (...args) => {
      const checked = await original(...args);
      await prisma.agentFileShare.update({
        where: { storageNodeId: task.serverId }, data: { rootIdentity: "v2:" + "b".repeat(64) },
      });
      return checked;
    });
    expect((await retry(task.id)).status).toBe(409);
    expect((await retry(task.id)).status).toBe(404);
    expect(await prisma.downloadTask.count({ where: { serverId: task.serverId } })).toBe(1);
  });

  it("keeps a direct retry on the same endpoint during admission and while queued", async () => {
    const task = await fixture();
    const where = { id: task.serverId };
    const server = await prisma.server.findUniqueOrThrow({ where, include: { storageNode: true } });
    const directEndpoint = directEndpointIdentity(server);
    await prisma.downloadTask.update({
      where: { id: task.id }, data: { transferManifest: { directEndpoint, phase: "dispatched", cleanupComplete: true } },
    });
    const first = await retry(task.id);
    expect(first.status).toBe(200);
    const queued = await prisma.downloadTask.findUniqueOrThrow({ where: { id: (await first.json()).taskId } });
    expect(queued.transferManifest).toMatchObject({ directEndpoint, phase: "queued" });

    const original = capacity.downloadWriteCapacity;
    vi.spyOn(capacity, "downloadWriteCapacity").mockImplementationOnce(async (...args) => {
      const checked = await original(...args);
      await prisma.server.update({ where, data: { host: "new.fixture.invalid" } });
      return checked;
    });
    expect((await retry(task.id)).status).toBe(409);
    expect((await retry(task.id)).status).toBe(404);
    const page = await (await GET(new Request(endpoint + "?serverId=" + task.serverId))).json();
    expect(page.tasks).toHaveLength(2);
    for (const entry of page.tasks) {
      expect(entry.destinationChanged).toBe(true);
      expect(entry.server).not.toHaveProperty("agentTokenHash");
      expect(entry.server).not.toHaveProperty("username");
      expect(entry.server).not.toHaveProperty("hostKeySha256");
    }
  });

  it("never echoes a stored URL on failed dispatch and rolls back the new task", async () => {
    const task = await fixture();
    vi.spyOn(worker, "enqueueDownloadExecutionJob").mockRejectedValueOnce(new Error("Unavailable " + url));
    const result = await retry(task.id);
    expect(result.status).toBe(500);
    expect(await result.text()).not.toMatch(/private-|remainingUrls/);
    expect(await prisma.downloadTask.count({ where: { serverId: task.serverId } })).toBe(1);
  });
});
