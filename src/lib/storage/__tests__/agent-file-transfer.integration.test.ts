// @vitest-environment node
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createSessionToken, getSessionCookieName, verifySessionToken, type SessionPayload } from "@/lib/auth/session";
import { appendMediaUploadChunk } from "@/lib/upload/service";
import { initMediaUploadSession } from "@/lib/storage/upload-session";
import { cleanupMediaUploadTempDir } from "@/lib/storage/upload-chunks";
import { createApiToken } from "@/lib/api-token/service";
import { GET as download } from "@/app/api/storage/webdav-download/route";
import { POST } from "@/app/api/agent/v1/files/route";
import { createStorageNode } from "../service-nodes";
import { pairFileShare } from "../agent-file-queue";
import { completeStorageFileUpload } from "../resumable-upload";
import { createAgentFileClient } from "../agent-file-client";

import { checkDriveWorkflows, checkDriveOwnership } from "./agent-drive-workflows";
import { startNativeAgentHub } from "@/lib/server/__tests__/native-agent-hub";

const sessionCookieState = vi.hoisted(() => ({ name: "", value: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      sessionCookieState.name && name === sessionCookieState.name && sessionCookieState.value
        ? { value: sessionCookieState.value }
        : undefined,
  }),
  headers: async () => new Headers(),
}));

vi.mock("undici", async importOriginal => {
  const original = await importOriginal<typeof import("undici")>();
  return { ...original, request: vi.fn(original.request) };
});
const binary = process.env.VCH_TEST_FILE_AGENT;
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1" || !binary)(
  "native outbound file Agent",
  () => {
    const id = `files-${randomUUID()}`;
    const actor: SessionPayload = {
      userId: id,
      username: id,
      roles: ["admin"],
      permissions: ["storage:manage-node", "storage:write", "storage:read", "share:create"],
      currentTeamId: id,
      mustChangePassword: false,
    };
    let readToken: string, writeToken: string;
    let dir: string, nodeId: string, hub: string, token: string, sessionId: string;
    let fixture: Awaited<ReturnType<typeof startNativeAgentHub>>;
    let disconnectAfterChunk = false;
    let successfulPolls = 0;
    const operations = new Map<string, string>();
    const resumeOffsets: number[] = [];
    async function start(writable: boolean) {
      // seenAt is throttled and may still belong to the previous process on restart.
      const previousPolls = successfulPolls;
      const agent = await fixture.start(binary!, JSON.stringify({ hub, token, root: join(dir, "shared"), writable }));
      await agent.waitFor("file Agent pairing", async () => {
        const share = await prisma.agentFileShare.findUniqueOrThrow({ where: { storageNodeId: nodeId } });
        return successfulPolls > previousPolls && !!share.seenAt && share.writable === writable;
      });
    }
    beforeAll(async () => {
      fixture = await startNativeAgentHub(id, {
        path: "/api/agent/v1/files",
        post: POST,
        observe(body, raw, status) {
          const previous = JSON.parse(body).receipt;
          const previousOp = previous && operations.get(previous.id);
          if (previousOp === "begin") resumeOffsets.push(previous.result.offset);
          if (status === 200) {
            successfulPolls++;
            const { job } = JSON.parse(raw);
            if (job) operations.set(job.id, job.operation.op);
          }
          if (disconnectAfterChunk && previousOp === "chunk") {
            disconnectAfterChunk = false;
            return "disconnect";
          }
        },
      });
      ({ dir, hub } = fixture);
      await mkdir(join(dir, "shared"));
      await prisma.identityTemplate.create({ data: { id, name: id, permissions: ["storage:read", "storage:write", "api-token:manage", "share:create"] } });
      await prisma.user.create({
        data: {
          id,
          username: id,
          passwordHash: "not-a-login",
          status: "ACTIVE",
          mustChangePassword: false,
          currentTeamId: id,
          teamMembership: { create: { teamId: id, identityTemplateId: id } },
        },
      });
      sessionCookieState.name = getSessionCookieName();
      sessionCookieState.value = await createSessionToken(actor);
      const session = await verifySessionToken(sessionCookieState.value);
      readToken = (await createApiToken({ session, name: "read drive", scopes: ["storage:read"] })).token;
      writeToken = (await createApiToken({ session, name: "queue download", scopes: ["storage:write"] })).token;
      const node = await createStorageNode(
        {
          name: id,
          driver: "AGENT",
          basePath: "/",
          serverId: id,
          directAccessMode: "PROXY",
          isDefault: false,
          directAccessExpiresSeconds: 300,
        },
        actor,
      );
      nodeId = node.id;
      token = await pairFileShare(nodeId, actor);
    }, 30_000);
    afterAll(async () => {
      await fixture?.stop();
      if (sessionId) await cleanupMediaUploadTempDir(sessionId);
      if (nodeId) await prisma.storageNode.deleteMany({ where: { id: nodeId } });
      // The hub takes its customer and server along, which these rows still name.
      await prisma.user.deleteMany({ where: { id } });
      await prisma.identityTemplate.deleteMany({ where: { id } });
      await fixture?.close();
    });
    it("resumes a website upload after the Agent process dies, checks the bytes, and revokes the old drive on a mode switch", async () => {
      await start(true);
      // The same file credential cannot silently move an existing drive to another directory.
      const mismatched = await POST(
        new Request(hub + "/api/agent/v1/files", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify({ writable: true, rootIdentity: "v2:" + "0".repeat(64) }),
        }),
      );
      expect(mismatched.status).toBe(401);
      const name = "db  backup.bin";
      const data = randomBytes(8 * 1024 * 1024 + 29),
        chunkSize = 1024 * 1024;
      const upload = await initMediaUploadSession({
        userId: id,
        filename: name,
        mimeType: "application/octet-stream",
        totalSize: data.length,
        chunkSize,
        storageNodeId: nodeId,
        relativePath: name,
        session: actor,
      });
      sessionId = upload.id;
      for (let at = 0; at < data.length; at += chunkSize) {
        const buffer = data.subarray(at, at + chunkSize);
        await appendMediaUploadChunk({
          sessionId,
          userId: id, teamId: actor.currentTeamId,
          index: at / chunkSize,
          size: buffer.length,
          buffer,
        });
      }
      disconnectAfterChunk = true;
      await expect(completeStorageFileUpload({ sessionId, session: actor })).rejects.toThrow();
      expect(await prisma.mediaUploadSession.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
        status: "UPLOADING",
        recoveryRequired: false,
      });
      await expect(stat(join(dir, "shared", name))).rejects.toMatchObject({ code: "ENOENT" });
      await start(true);
      await completeStorageFileUpload({ sessionId, session: actor });
      expect(resumeOffsets).toContain(chunkSize);
      const actual = await readFile(join(dir, "shared", name));
      const expectedDigest = createHash("sha256").update(data).digest("hex");
      expect(createHash("sha256").update(actual).digest("hex")).toBe(expectedDigest);
      const client = createAgentFileClient(nodeId);
      expect((await client.list()).map((entry) => entry.name)).toEqual([name]);
      const url = hub + "/api/storage/webdav-download?" + new URLSearchParams({ nodeId, path: name });
      const requestDownload = (range?: string) =>
        download(
          new Request(url, { headers: { authorization: "Bearer " + readToken, ...(range ? { range } : {}) } }),
        );
      const whole = await requestDownload();
      expect(whole.status).toBe(200);
      const all = await whole.arrayBuffer();
      expect(createHash("sha256").update(Buffer.from(all)).digest("hex")).toBe(expectedDigest);
      const partial = await requestDownload(`bytes=${chunkSize - 10}-${chunkSize + 12}`);
      expect(partial.status).toBe(206);
      const range = await partial.arrayBuffer();
      expect(Buffer.from(range)).toEqual(data.subarray(chunkSize - 10, chunkSize + 13));
      await checkDriveWorkflows({ actor, serverId: id, nodeId, root: join(dir, "shared"), hub, readToken, writeToken, uploaded: name });
      await prisma.userStorageAccess.create({
        data: { userId: id, storageNodeId: nodeId, pathPrefix: "restricted", canRead: true },
      });
      expect((await requestDownload()).status).toBe(403);
      const observation = await prisma.agentFileShare.findUniqueOrThrow({ where: { storageNodeId: nodeId } });
      expect(observation.lastReadAt).toBeInstanceOf(Date);
      expect(observation.lastWriteAt).toBeInstanceOf(Date);
      await start(false);
      await expect(client.write("disabled.txt", "test")).rejects.toThrow();
      await prisma.server.update({ where: { id }, data: { managementMode: "DIRECT", agentTokenHash: null } });
      const poll = () =>
        POST(
          new Request(hub + "/api/agent/v1/files", {
            method: "POST",
            headers: { authorization: "Bearer " + token },
            body: JSON.stringify({ writable: false, rootIdentity: "v2:" + "0".repeat(64) }),
          }),
        );
      expect((await poll()).status).toBe(401);
      await prisma.server.update({
        where: { id },
        data: { managementMode: "AGENT", agentTokenHash: "new-identity" },
      });
      expect((await poll()).status).toBe(401);
      await checkDriveOwnership(actor, id, nodeId);
    }, 240_000);
  },
);
