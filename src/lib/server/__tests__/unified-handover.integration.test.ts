// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as bootstrap } from "@/app/api/agent/v1/bootstrap/route";
import { POST as poll } from "@/app/api/agent/v1/poll/route";
import { POST as install } from "@/app/api/servers/[id]/agent/route";
import { requireApiPermission } from "@/lib/auth/require-api-permission";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { issueServerAgentToken, tokenHash } from "../agent/identity";

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: vi.fn() }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("unified Agent control handover", () => {
  const id = randomUUID();
  const key = "agent.install." + id;
  const hub = "https://hub.example";
  const session: SessionPayload = {
    userId: id, username: id, currentTeamId: id, roles: ["admin"], permissions: ["server:write"], mustChangePassword: false,
  };
  const request = (token: string, version: unknown, payload = {}) => poll(new Request(hub + "/api/agent/v1/poll", {
    method: "POST", headers: { authorization: "Bearer " + token, "user-agent": "vch-agent/test" },
    body: JSON.stringify({ version, capabilities: ["command"], ...payload }),
  }));
  const stageRequest = () => install(new Request(`${hub}/api/servers/${id}/agent`, {
    method: "POST", body: JSON.stringify({ operation: "unified-config" }),
  }), { params: Promise.resolve({ id }) });
  async function stage() {
    const response = await stageRequest();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    const config = JSON.parse(body.config);
    expect(config).toMatchObject({ version: 2, hub, control: { token: expect.stringMatching(/^vca_/) } });
    expect(body.service).toContain("vch-agent");
    return config.control.token as string;
  }
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/test|_ci/.test(url.pathname)) {
      throw new Error("requires an isolated loopback test database");
    }
    vi.stubEnv("NEXT_PUBLIC_APP_URL", hub);
    vi.stubEnv("AUTH_SECRET", randomUUID());
    vi.mocked(requireApiPermission).mockResolvedValue({ session });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.server.create({ data: { id, name: id, teamId: id, host: "agent.invalid", username: "fixture", managementMode: "AGENT" } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.setting.deleteMany({ where: { key } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it.each(["LINUX", "WINDOWS"])("switches %s only after the candidate's valid first poll", async operatingSystem => {
    await prisma.server.update({ where: { id }, data: { operatingSystem } });
    const old = await issueServerAgentToken(id);
    const superseded = await stage();
    const candidate = await stage();
    if (operatingSystem === "WINDOWS") {
      const installer = await bootstrap(new Request(hub + "/api/agent/v1/bootstrap", {
        headers: { authorization: "Bearer " + candidate },
      }));
      expect(installer.status).toBe(401);
    }
    expect(await prisma.setting.findUniqueOrThrow({ where: { key } })).not.toHaveProperty("value", expect.stringContaining(candidate));
    expect((await request(superseded, "vch-agent/2.0")).status).toBe(401);
    expect((await request(candidate, 2)).status).toBe(400);
    expect((await request(candidate, "1.5.8")).status).toBe(401);
    expect((await request(old, "1.5.8")).status).toBe(200);
    expect((await prisma.server.findUniqueOrThrow({ where: { id } })).agentTokenHash).toBe(tokenHash(old));
    const replies = await Promise.all([request(candidate, "vch-agent/2.0"), request(candidate, "vch-agent/2.0")]);
    expect(replies.map(reply => reply.status)).toEqual([200, 200]);
    expect((await request(old, "1.5.8")).status).toBe(401);
    expect((await request(candidate, "vch-agent/2.0")).status).toBe(200);
    expect(await prisma.setting.findUnique({ where: { key } })).toBeNull();
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toMatchObject({
      agentTokenHash: tokenHash(candidate), agentVersion: "vch-agent/2.0",
    });
  });

  it.each([false, true])("drains the running command before rotating credentials (cancelled=%s)", async cancelled => {
    const old = await issueServerAgentToken(id);
    const running = await prisma.serverAgentJob.create({ data: { serverId: id, command: "first" } });
    expect(await (await request(old, "1.5.6")).json()).toMatchObject({ job: { id: running.id } });
    const candidate = await stage();
    const queued = await prisma.serverAgentJob.create({ data: { serverId: id, command: "second" } });
    if (cancelled) {
      await prisma.serverAgentJob.update({ where: { id: running.id }, data: { status: "CANCELLED", completedAt: null } });
    }
    const idle = { job: null, pollAfterMs: 5_000 };
    expect(await (await request(old, "1.5.6")).json()).toEqual(idle);
    expect(await (await request(candidate, "vch-agent/2.0")).json()).toEqual(idle);
    expect((await prisma.server.findUniqueOrThrow({ where: { id } })).agentTokenHash).toBe(tokenHash(old));
    expect(await prisma.setting.findUnique({ where: { key } })).toBeTruthy();
    const heartbeat = await request(old, "1.5.6", { heartbeatJobId: running.id });
    expect(await heartbeat.json()).toEqual({ ...idle, cancelled });
    const result = { jobId: running.id, exitCode: cancelled ? 130 : 0, stdout: "received" };
    expect(await (await request(old, "1.5.6", { result })).json()).toEqual(idle);
    expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
      status: cancelled ? "CANCELLED" : "COMPLETED", completedAt: expect.any(Date), stdout: "received",
    });
    expect((await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("PENDING");
    expect((await request(candidate, "vch-agent/2.0")).status).toBe(200);
    expect(await prisma.setting.findUnique({ where: { key } })).toBeNull();
    expect((await request(old, "1.5.6")).status).toBe(401);
  });

  it.each(["disabled", "archived"])("rejects staging and activation when the owner or host is %s", async reason => {
    const old = await issueServerAgentToken(id);
    const candidate = await stage();
    const proof = await prisma.setting.findUniqueOrThrow({ where: { key } });
    if (reason === "disabled") await prisma.server.update({ where: { id }, data: { enabled: false } });
    else await prisma.team.update({ where: { id }, data: { deletedAt: new Date() } });
    try {
      expect((await stageRequest()).status).toBe(reason === "disabled" ? 422 : 404);
      expect((await request(candidate, "vch-agent/2.0")).status).toBe(401);
      expect(await (await request(old, "1.5.6")).json()).toEqual({ job: null, pollAfterMs: 30_000 });
      expect(await prisma.setting.findUnique({ where: { key } })).toEqual(proof);
      expect((await prisma.server.findUniqueOrThrow({ where: { id } })).agentTokenHash).toBe(tokenHash(old));
    } finally {
      await prisma.server.update({ where: { id }, data: { enabled: true } });
      await prisma.team.update({ where: { id }, data: { deletedAt: null } });
    }
  });

  it("invalidates the proof after the endpoint changes or the activation window expires", async () => {
    const old = await issueServerAgentToken(id);
    const candidate = await stage();
    await prisma.server.update({ where: { id }, data: { host: "other.invalid" } });
    expect((await request(candidate, "vch-agent/2.0")).status).toBe(401);
    const expired = await stage();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      expect((await request(expired, "vch-agent/2.0")).status).toBe(401);
      const job = await prisma.serverAgentJob.create({ data: { serverId: id, command: "after expiry", timeoutMs: 1_200_000 } });
      expect(await (await request(old, "1.5.6")).json()).toMatchObject({ job: { id: job.id } });
    } finally {
      vi.useRealTimers();
    }
  });
});
