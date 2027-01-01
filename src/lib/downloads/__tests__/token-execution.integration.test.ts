// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH, POST } from "@/app/api/downloads/route";
import { hashApiToken } from "@/lib/auth/api-token-verification";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { runDownloadExecutionJobWorkerOnce } from "../execution-worker";

const transfer = vi.hoisted(() => vi.fn());
vi.mock("../execution", async original => ({
  ...await original<typeof import("../execution")>(),
  executeDirectDownload: transfer, executeAria2RelayDownload: transfer,
}));
vi.mock("@/lib/i18n/translations", async original => ({
  ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en",
}));
vi.mock("@/lib/aria2/service", async original => ({
  ...await original<typeof import("@/lib/aria2/service")>(), tellStatus: async () => ({ status: "paused" }),
}));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("queued bearer downloads", () => {
  const id = randomUUID();
  const url = "https://93.184.216.34/file.zip?signature=private";
  const input = { serverId: id, url, targetPath: "docs" };
  const task = (taskId: string) => prisma.downloadTask.findUniqueOrThrow({ where: { id: taskId }, include: { job: true } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.identityTemplate.create({ data: { id, name: id, permissions: ["storage:write", "storage:read", "storage:manage-node"] } });
    await prisma.user.create({ data: {
      id, username: id, passwordHash: "unused", status: "ACTIVE", mustChangePassword: false, currentTeamId: id,
      teamMembership: { create: { teamId: id, identityTemplateId: id } },
    } });
    await prisma.server.create({ data: {
      id, name: id, teamId: id, host: "192.0.2.5", username: "fixture", managementMode: "AGENT",
      storageNode: { create: { id, name: id, teamId: id, basePath: "/drive", driver: "SFTP" } },
    } });
    await prisma.userStorageAccess.create({ data: {
      userId: id, storageNodeId: id, pathPrefix: "docs", canRead: true, canWrite: true, quotaBytes: BigInt(2048),
    } });
  });
  beforeEach(() => {
    transfer.mockReset().mockImplementation(async ({ taskId }) => {
      await prisma.downloadTask.update({ where: { id: taskId }, data: { status: "COMPLETED" } });
    });
  });

  async function issue(scopes = ["storage:write"]) {
    const secret = "whr_" + randomUUID().replaceAll("-", "");
    const token = await prisma.apiToken.create({ data: {
      name: "download client", tokenHash: hashApiToken(secret), tokenPrefix: secret.slice(0, 8), tokenSuffix: secret.slice(-6),
      scopes, createdBy: id, teamId: id,
    } });
    const post = (body: typeof input | { retryTaskId: string }) => POST(new Request("https://fixture.invalid/api/downloads", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { token, post, secret };
  }

  it("keeps only the token id in the queue and applies the token's path quota to the relay", async () => {
    const { token, post, secret } = await issue();
    const response = await post(input);
    expect(response.status).toBe(200);
    const { taskId } = await response.json();
    const queued = await task(taskId);
    expect(queued.job?.payload).toMatchObject({ taskId, apiTokenId: token.id });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "download.create", detail: { path: ["taskId"], equals: taskId } } });
    expect(audit.detail).toMatchObject({
      tokenId: token.id, tokenName: token.name, tokenPrefix: token.tokenPrefix, tokenSuffix: token.tokenSuffix,
    });
    const stored = JSON.stringify([queued.job?.payload, audit.detail]);
    for (const value of [secret, token.tokenHash, "signature=private"]) expect(stored).not.toContain(value);
    expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
    expect(transfer).toHaveBeenCalledWith(expect.objectContaining({
      claim: expect.objectContaining({ apiTokenId: token.id }), stagedHttp: true,
      limits: expect.objectContaining({ remainingBytes: BigInt(2048) }),
    }));
    expect(await task(taskId)).toMatchObject({ status: "COMPLETED", job: { status: "COMPLETED" } });
  });

  it.each(["revoked", "expired", "scope removed", "invalid id", "owner missing"])("ends both rows before transfer when %s", async reason => {
    const { token, post } = await issue();
    const response = await post(input);
    expect(response.status).toBe(200);
    const { taskId } = await response.json();
    const where = { id: token.id };
    if (reason === "revoked") await prisma.apiToken.update({ where, data: { revokedAt: new Date() } });
    if (reason === "expired") await prisma.apiToken.update({ where, data: { expiresAt: new Date(0) } });
    if (reason === "scope removed") await prisma.apiToken.update({ where, data: { scopes: ["storage:read"] } });
    if (reason === "invalid id") {
      const { job } = await task(taskId);
      await prisma.job.update({ where: { id: job!.id }, data: { payload: { ...job!.payload as object, apiTokenId: null } } });
    }
    if (reason === "owner missing") await prisma.downloadTask.update({ where: { id: taskId }, data: { createdBy: null } });
    expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
    expect(transfer).not.toHaveBeenCalled();
    expect(await task(taskId)).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining("api.auth.invalidToken"), job: { status: "FAILED", attempts: 1 },
    });
  });

  it.each(["scope", "path"])("requires read access for a retry at submission and dispatch (%s)", async restriction => {
    const prior = await prisma.downloadTask.create({ data: {
      ...input, targetPath: "/drive/docs", directStorageNodeId: id, teamId: id, createdBy: id, status: "FAILED",
    } });
    const retry = { retryTaskId: prior.id };
    const writeOnly = await issue();
    expect((await writeOnly.post(retry)).status).toBe(404);
    const { token, post } = await issue(["storage:read", "storage:write"]);
    const response = await post(retry);
    expect(response.status).toBe(200);
    const { taskId } = await response.json();
    const where = { userId: id, storageNodeId: id };
    if (restriction === "scope") await prisma.apiToken.update({ where: { id: token.id }, data: { scopes: ["storage:write"] } });
    else await prisma.userStorageAccess.updateMany({ where, data: { canRead: false } });
    try {
      expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
      expect(transfer).not.toHaveBeenCalled();
      expect(await task(taskId)).toMatchObject({ status: "FAILED", job: { status: "FAILED" } });
    } finally {
      if (restriction === "path") await prisma.userStorageAccess.updateMany({ where, data: { canRead: true } });
    }
  });

  it("carries the original grant into a replacement executor when another token resumes a paused relay", async () => {
    const { token, post } = await issue();
    const { taskId } = await (await post(input)).json();
    const previous = await task(taskId);
    await prisma.job.update({ where: { id: previous.jobId! }, data: { status: "FAILED" } });
    await prisma.downloadTask.update({ where: { id: taskId }, data: {
      relayMode: true, aria2Gid: "gid", transferManifest: { pausedUntil: Date.now() + 60_000 },
    } });
    const resumer = await issue();
    const response = await PATCH(new Request("https://fixture.invalid/api/downloads", {
      method: "PATCH", headers: { authorization: `Bearer ${resumer.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ taskId, action: "resume" }),
    }));
    expect(response.status).toBe(200);
    const resumed = await task(taskId);
    expect(resumed.jobId).not.toBe(previous.jobId);
    expect(resumed.job?.payload).toMatchObject({ apiTokenId: token.id });
    await prisma.apiToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } });
    expect(await runDownloadExecutionJobWorkerOnce()).toBe(true);
    expect(transfer).not.toHaveBeenCalled();
    expect(await task(taskId)).toMatchObject({ status: "FAILED", job: { status: "FAILED" } });
  });
});
