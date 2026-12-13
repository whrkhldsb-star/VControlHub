// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { stageWindowsAgentToken, tokenHash } from "@/lib/server/agent/identity";
import { WINDOWS_AGENT_VERSION } from "@/lib/server/agent-version";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { POST } from "../route";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Windows installer replay (PostgreSQL)", () => {
  const id = randomUUID();
  const token = `vca_${id}_install-${randomUUID()}`;
  const poll = (body: object) => POST(new Request("https://hub.test/api/agent/v1/poll", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ version: WINDOWS_AGENT_VERSION, ...body }),
  }));
  const installer = () => poll({ stopping: true, installDrain: true });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    vi.stubEnv("AUTH_SESSION_SECRET", randomUUID());
    await prisma.server.create({ data: {
      id, name: id, host: id + ".test", username: "Administrator", port: 3389, operatingSystem: "WINDOWS",
      managementMode: "AGENT", agentTokenHash: tokenHash(token), agentLastSeenAt: new Date(),
    } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("waits for the running task's receipt, fences new claims through restart and respects a newer installer", async () => {
    const running = await prisma.serverAgentJob.create({ data: { serverId: id, command: "running" } });
    expect(await (await poll({})).json()).toMatchObject({ job: { id: running.id } });
    const queued = await prisma.serverAgentJob.create({ data: { serverId: id, command: "next" } });
    expect(await (await installer()).json()).toMatchObject({ drained: false, job: null });
    await prisma.serverAgentJob.update({ where: { id: running.id }, data: { status: "CANCELLED" } });
    expect(await (await installer()).json()).toMatchObject({ drained: false });
    expect(await (await poll({ result: { jobId: running.id, exitCode: 130 } })).json()).toMatchObject({ job: null });
    expect(await (await installer()).json()).toMatchObject({ drained: true, job: null });
    expect(await (await poll({})).json()).toMatchObject({ job: null });
    expect((await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("PENDING");
    await prisma.agentInstallSlot.updateMany({ where: { serverId: id }, data: { expiresAt: new Date(0) } });
    expect(await (await poll({})).json()).toMatchObject({ job: { id: queued.id } });
    await prisma.$transaction(tx => stageWindowsAgentToken(tx, id, {}));
    expect((await installer()).status).toBe(401);
  });
});
