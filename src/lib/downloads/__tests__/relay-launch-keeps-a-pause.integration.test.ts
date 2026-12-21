// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ directory: "", duringLaunch: async () => {} }));
vi.mock("@/lib/runtime/platform-paths", async original => ({
  ...await original<typeof import("@/lib/runtime/platform-paths")>(), relayTempDir: (id: string) => join(io.directory, id),
}));
vi.mock("@/lib/aria2/service", async original => ({
  ...await original<typeof import("@/lib/aria2/service")>(),
  ensureAria2Daemon: async () => {},
  pauseDownload: async (gid: string) => gid,
  // aria2 knows the reserved gid from here on: the user can pause it before the hub records the launch.
  addUri: async (_urls: string[], options: Record<string, string>) => { await io.duringLaunch(); return options.gid; },
}));
vi.mock("@/lib/downloads/redirect-chain", () => ({
  resolveDownloadRedirects: async (url: string) => ({ ok: true, url }),
  pinHttpSourceForAria2: (url: string) => ({ uri: url, options: {} }),
}));
// The launch is what is under test; polling the transfer afterwards is not.
vi.mock("@/lib/downloads/relay-poll", async original => ({
  ...await original<typeof import("@/lib/downloads/relay-poll")>(), pollRelayUntilComplete: async () => null,
}));

import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { controlDownloadTask } from "../control";
import { executeAria2RelayDownload } from "../execution";
import { relayPausedUntil } from "../transfer-manifest";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("recording a relay's launch", () => {
  const id = "w5c2-launch-" + randomUUID();
  const admin: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  const server = {
    id, teamId: id, origin: "PLATFORM", host: "relay-launch.invalid", port: 22, username: "fixture", operatingSystem: "LINUX",
    managementMode: "DIRECT", connectionType: "PASSWORD", sshKeyId: null, password: null, hostKeySha256: null,
  };
  const launch = async (title: string) => {
    const taskId = `${id}-${title}`;
    await prisma.downloadTask.create({ data: { id: taskId, teamId: id, createdBy: id, serverId: id, directStorageNodeId: id, relayMode: true,
      url: "https://fixture.invalid/item.iso", targetPath: "/drive" } });
    const job = await prisma.job.create({ data: { type: "download.execute", title: taskId, payload: { taskId }, status: "RUNNING",
      workerId: id, attempts: 1, leaseExpiresAt: new Date(Date.now() + 600_000) } });
    await executeAria2RelayDownload(taskId, server, ["https://fixture.invalid/item.iso"], "/drive", null, null, id, undefined,
      undefined, false, { id: job.id, workerId: id, attempts: 1 });
    return prisma.downloadTask.findUniqueOrThrow({ where: { id: taskId } });
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    io.directory = await mkdtemp(join(tmpdir(), "relay-launch-"));
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: server.host, username: server.username } });
    await prisma.storageNode.create({ data: { id, name: id, teamId: id, serverId: id, basePath: "/drive", driver: "SFTP" } });
  });
  afterAll(async () => {
    await prisma.downloadTask.deleteMany({ where: { serverId: id } });
    await prisma.job.deleteMany({ where: { workerId: id } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    if (io.directory) await rm(io.directory, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  it("marks the transfer dispatched and in progress", async () => {
    io.duringLaunch = async () => {};
    const task = await launch("running");
    expect(task).toMatchObject({ status: "RUNNING", progress: t("backend.downloads.progress.relayInProgress"),
      transferManifest: { phase: "dispatched", deadline: expect.any(Number) } });
    expect(relayPausedUntil(task.transferManifest)).toBeUndefined();
  });

  it("keeps a pause that landed after aria2 took the gid: paused, with the pause's deadline and progress", async () => {
    let pausedUntil: number | undefined;
    io.duringLaunch = async () => {
      const taskId = `${id}-paused`;
      expect(await controlDownloadTask(admin, { taskId, action: "pause" }, "en")).toEqual({ success: true });
      pausedUntil = relayPausedUntil((await prisma.downloadTask.findUniqueOrThrow({ where: { id: taskId } })).transferManifest);
    };
    const task = await launch("paused");
    expect(pausedUntil).toBeGreaterThan(Date.now());
    expect(task).toMatchObject({ status: "PENDING", aria2Gid: expect.stringMatching(/^[a-f0-9]{16}$/), progress: "Paused",
      transferManifest: { phase: "dispatched", deadline: expect.any(Number), pausedUntil } });
  });
});
