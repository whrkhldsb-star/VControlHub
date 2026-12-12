// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { toggleServerEnabled } from "@/lib/server/service-profiles";
import { getFileChannel } from "@/lib/storage/agent-file-queue";
import { POST as poll } from "../poll/route";
import { POST as files } from "../files/route";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Agent suspension and revocation (PostgreSQL)", () => {
  const id = randomUUID().replaceAll("-", "");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const token = `vca_${id}_${digest(id)}`;
  const agentHash = digest(token);
  const fileToken = `vcf_${id}_${digest(token)}`;
  const tokenHash = digest(fileToken);
  const rootIdentity = "v2:" + tokenHash;
  const request = (path: string, bearer: string, body: object) => new Request("https://hub.test/api/agent/v1/" + path, {
    method: "POST", headers: { authorization: "Bearer " + bearer, host: "hub.test" }, body: JSON.stringify(body),
  });
  const commandPoll = (extra = {}) => poll(request("poll", token, { version: "1.5.0", capabilities: ["self-update"], ...extra }));
  const filePoll = (extra = {}) => files(request("files", fileToken, { rootIdentity, writable: true, ...extra }));

  beforeAll(async () => {
    const db = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(db.hostname) || !/audit|test|_ci/.test(db.pathname)) throw new Error("requires a local test database");
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.server.create({ data: {
      id, teamId: id, name: id, host: id + ".test", username: "fixture", managementMode: "AGENT", agentTokenHash: agentHash,
    } });
    await prisma.storageNode.create({ data: {
      id, teamId: id, name: id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { id, teamId: id, serverId: id, tokenHash, agentHash, rootIdentity } },
    } });
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it.each(["disabled", "archived"])("drains existing work and resumes both channels after %s suspension", async reason => {
    const running = await prisma.serverAgentJob.create({ data: { serverId: id, command: "running", status: "CLAIMED" } });
    const call = { shareId: id, tokenHash, payload: { op: "stat" }, expiresAt: new Date(Date.now() + 60_000) };
    const previous = await prisma.agentFileCall.create({ data: { ...call, payload: { op: "publish" }, claimed: true } });
    const next = await prisma.agentFileCall.create({ data: call });
    if (reason === "disabled") {
      // Agent-only Linux enablement requires a heartbeat less than 90 seconds old.
      await prisma.server.update({ where: { id }, data: { enabled: false, agentLastSeenAt: new Date(Date.now() - 120_000) } });
    } else {
      await prisma.team.update({ where: { id }, data: { deletedAt: new Date() } });
    }
    // Disabling cancels existing pending jobs. Exercise a claim that races a later enqueue.
    const queued = await prisma.serverAgentJob.create({ data: { serverId: id, command: "queued" } });
    const heartbeat = await commandPoll({ heartbeatJobId: running.id });
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toMatchObject({ cancelled: false, job: null });
    const idle = await commandPoll({ result: { jobId: running.id, exitCode: 0 } });
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ pollAfterMs: 30_000, job: null });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: running.id } })).toMatchObject({ status: "COMPLETED" });
    const paused = await filePoll({ receipt: { id: previous.id, result: { offset: 0 } } });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({ job: null });
    expect(await prisma.agentFileCall.findUnique({ where: { id: previous.id } })).toMatchObject({ result: { offset: 0 } });
    expect((await prisma.agentFileShare.findUniqueOrThrow({ where: { id } })).lastWriteAt).toBeInstanceOf(Date);
    await expect(getFileChannel(id)).rejects.toMatchObject({ name: "BusinessError" });

    expect(await prisma.serverAgentJob.findUnique({ where: { id: queued.id } })).toMatchObject({ status: "PENDING" });
    if (reason === "disabled") await toggleServerEnabled(id);
    else await prisma.team.update({ where: { id }, data: { deletedAt: null } });
    expect(await (await commandPoll()).json()).toMatchObject({ job: { id: queued.id } });
    expect(await (await filePoll()).json()).toMatchObject({ job: { id: next.id } });
  });

  it("rejects a mode switch and revoked credentials even when disabled", async () => {
    await prisma.server.update({ where: { id }, data: { enabled: false, managementMode: "DIRECT" } });
    expect((await commandPoll()).status).toBe(401);
    expect((await filePoll()).status).toBe(401);
    await prisma.server.update({ where: { id }, data: { managementMode: "AGENT", agentTokenHash: "rotated" } });
    expect((await commandPoll()).status).toBe(401);
    expect((await filePoll()).status).toBe(401);
    await prisma.agentFileShare.update({ where: { id }, data: { tokenHash: null } });
    expect((await filePoll()).status).toBe(401);
  });
});
