// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as bootstrap } from "@/app/api/agent/v1/bootstrap/route";
import { POST as poll } from "@/app/api/agent/v1/poll/route";
import { POST as install } from "@/app/api/servers/[id]/agent/route";
import { requireApiPermission } from "@/lib/auth/require-api-permission";
import type { SessionPayload } from "@/lib/auth/session";
import { acquireAdvisoryLock, closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { isNativeAgentVersion } from "../agent-version";
import { issueServerAgentToken, tokenHash } from "../agent/identity";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const mocks = vi.hoisted(() => ({ pin: null as unknown }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: vi.fn() }));
vi.mock("../agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));

const PIN = {
  tag: "v9.8.7",
  windows: {
    amd64: { name: "vch-agent-windows-amd64.exe", size: 4096, sha256: "a".repeat(64) },
    arm64: { name: "vch-agent-windows-arm64.exe", size: 8192, sha256: "b".repeat(64) },
  },
};
const NATIVE = "vch-agent/9.8.7";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("native Windows Agent install from the server page", () => {
  const id = randomUUID();
  const other = randomUUID();
  const hub = "https://hub.example";
  const admin: SessionPayload = {
    userId: id, username: id, currentTeamId: id, roles: ["admin"], permissions: ["server:write"], mustChangePassword: false,
  };
  const slot = () => prisma.agentInstallSlot.findFirst({ where: { serverId: id } });
  const server = () => prisma.server.findUniqueOrThrow({ where: { id } });
  const agentPoll = (token: string, payload: object) => poll(new Request(hub + "/api/agent/v1/poll", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(payload),
  }));
  const native = (token: string, payload = {}) => agentPoll(token, { version: NATIVE, capabilities: ["metrics", "command"], ...payload });
  const installerDrain = (token: string) => agentPoll(token, { version: NATIVE, stopping: true, installDrain: true });
  const script = (token: string, payload = {}) => agentPoll(token, { version: "1.5.6", capabilities: ["metrics", "command"], ...payload });
  const download = (token: string) => bootstrap(new Request(hub + "/api/agent/v1/bootstrap", { headers: { authorization: "Bearer " + token } }));
  const request = (operation: string, serverId = id) => install(new Request(`${hub}/api/servers/${serverId}/agent`, {
    method: "POST", body: JSON.stringify({ operation }),
  }), { params: Promise.resolve({ id: serverId }) });
  async function stage() {
    const response = await request("native-install-command");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const { installCommand, expiresAt } = await response.json();
    const [, header, argument] = /Authorization = 'Bearer (vca_[^']+)' \}\)\)\) '(vca_[^']+)'$/.exec(installCommand)!;
    expect(argument).toBe(header);
    expect(installCommand).toContain("-Uri 'https://hub.example/api/agent/v1/bootstrap'");
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    return header!;
  }

  beforeAll(async () => {
    assertDisposableTestDatabase();
    vi.stubEnv("NEXT_PUBLIC_APP_URL", hub);
    vi.stubEnv("AUTH_SECRET", randomUUID());
    await prisma.team.createMany({ data: [{ id, name: id, slug: id }, { id: other, name: other, slug: other }] });
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.server.create({ data: {
      id, name: id, teamId: id, host: "w5e-native.invalid", port: 3389, username: "Administrator", operatingSystem: "WINDOWS", managementMode: "AGENT",
    } });
  });
  beforeEach(async () => {
    mocks.pin = PIN;
    vi.mocked(requireApiPermission).mockResolvedValue({ session: admin });
    await prisma.server.update({ where: { id }, data: { operatingSystem: "WINDOWS" } });
    await prisma.agentInstallSlot.deleteMany({ where: { serverId: id } });
    await prisma.serverAgentJob.deleteMany({ where: { serverId: id } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.server.deleteMany({ where: { id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id: { in: [id, other] } } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("hands a script Agent's server to the native Agent once the script Agent reported its claimed work", async () => {
    const old = await issueServerAgentToken(id);
    const running = await prisma.serverAgentJob.create({ data: { serverId: id, command: "running" } });
    expect(await (await script(old)).json()).toMatchObject({ job: { id: running.id } });
    const token = await stage();
    expect(await slot()).toMatchObject({ purpose: "unified" });
    expect(await prisma.auditLog.findFirst({ where: { actorId: id, action: "server.agent_handover_staged" }, orderBy: { createdAt: "desc" } }))
      .toMatchObject({ severity: "WARNING", teamId: id, detail: expect.objectContaining({ serverId: id, installer: "windows-native", release: "v9.8.7" }) });
    const queued = await prisma.serverAgentJob.create({ data: { serverId: id, command: "queued" } });

    const installer = await download(token);
    expect(installer.status).toBe(200);
    const text = await installer.text();
    expect(text).toContain("param([string]$Token)");
    expect(text).not.toContain(token);

    // The script Agent keeps its credential and finishes its job; the installer waits for that.
    expect(await (await installerDrain(token)).json()).toEqual({ pollAfterMs: 5_000, job: null, drained: false });
    expect(await (await script(old)).json()).toEqual({ pollAfterMs: 5_000, job: null });
    expect(await (await script(old, { result: { jobId: running.id, exitCode: 0, stdout: "done" } })).json()).toEqual({ pollAfterMs: 5_000, job: null });
    expect(await (await installerDrain(token)).json()).toEqual({ pollAfterMs: 5_000, job: null, drained: true });

    expect(await server()).toMatchObject({ agentTokenHash: tokenHash(token), agentVersion: NATIVE });
    expect((await script(old)).status).toBe(401);
    // Only the restart pause is left: claims wait until the installer replaced the Agent and started vch-agent.
    expect((await slot())!.purpose).toBe("windows");
    // Work queued before the switch was never dispatched: the switch cancels it, as every handover does.
    expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date) });
    const next = await prisma.serverAgentJob.create({ data: { serverId: id, command: "next" } });
    expect(await (await native(token)).json()).toEqual({ pollAfterMs: 5_000, job: null });
    await prisma.agentInstallSlot.updateMany({ where: { serverId: id }, data: { expiresAt: new Date(0) } });
    expect(await (await native(token)).json()).toMatchObject({ job: { id: next.id } });
    const shown = await server();
    expect(isNativeAgentVersion(shown.agentVersion)).toBe(true);
    expect(shown.agentCapabilities).toEqual(["metrics", "command"]);
  });

  it("switches on the native Agent's own first poll and clears the slot when no installer asked first", async () => {
    const old = await issueServerAgentToken(id);
    const token = await stage();
    expect((await script(old)).status).toBe(200);
    expect((await native(token)).status).toBe(200);
    expect(await slot()).toBeNull();
    expect(await server()).toMatchObject({ agentTokenHash: tokenHash(token), agentVersion: NATIVE });
    expect((await script(old)).status).toBe(401);
  });

  it("refuses an install command that expired or that a newer command replaced, at the bootstrap and the poll", async () => {
    const old = await issueServerAgentToken(id);
    const superseded = await stage();
    const current = await stage();
    expect((await download(superseded)).status).toBe(401);
    expect((await installerDrain(superseded)).status).toBe(401);
    expect((await download(current)).status).toBe(200);
    expect((await request("install-command")).status).toBe(200);
    expect((await download(current)).status).toBe(401);
    expect((await native(current)).status).toBe(401);
    const expiring = await stage();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      expect((await download(expiring)).status).toBe(401);
      expect((await installerDrain(expiring)).status).toBe(401);
      expect((await native(expiring)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
    expect((await server()).agentTokenHash).toBe(tokenHash(old));
  });

  it("serves no installer to a unified credential of a Linux server", async () => {
    await prisma.server.update({ where: { id }, data: { operatingSystem: "LINUX" } });
    const response = await request("unified-config");
    expect(response.status).toBe(200);
    const token = JSON.parse((await response.json()).config).control.token as string;
    expect((await download(token)).status).toBe(404);
  });

  it("stages nothing for a Linux server, while no build is pinned, without write permission or outside the session's customers", async () => {
    await issueServerAgentToken(id);
    const before = await prisma.auditLog.count({ where: { actorId: id, action: "server.agent_handover_staged" } });
    await prisma.server.update({ where: { id }, data: { operatingSystem: "LINUX" } });
    expect((await request("native-install-command")).status).toBe(422);
    await prisma.server.update({ where: { id }, data: { operatingSystem: "WINDOWS" } });
    mocks.pin = null;
    const unpublished = await request("native-install-command");
    expect(unpublished.status).toBe(422);
    expect(JSON.stringify(await unpublished.json())).toMatch(/native Agent release is pinned|原生 Agent/);
    mocks.pin = PIN;
    vi.mocked(requireApiPermission).mockResolvedValue({ session: { ...admin, permissions: [] } });
    expect((await request("native-install-command")).status).toBe(403);
    vi.mocked(requireApiPermission).mockResolvedValue({ session: { ...admin, roles: ["operator"], currentTeamId: other } });
    expect((await request("native-install-command")).status).toBe(404);
    expect(await slot()).toBeNull();
    expect(await prisma.auditLog.count({ where: { actorId: id, action: "server.agent_handover_staged" } })).toBe(before);
  });

  it("waits for the server's lifecycle lock before it stages", async () => {
    await issueServerAgentToken(id);
    const release = await acquireAdvisoryLock("server-delete", id);
    let settled = false;
    const pending = request("native-install-command").finally(() => { settled = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      expect(await slot()).toBeNull();
    } finally {
      await release();
    }
    expect((await pending).status).toBe(200);
    expect(await slot()).toMatchObject({ purpose: "unified" });
  });
});
