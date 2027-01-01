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
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { controlDownloadTask } from "../control";
import { executeAria2RelayDownload } from "../execution";
import { enqueueDownloadExecutionJob } from "../execution-worker";
import { updateClaimedDownload } from "../claim";
import { yieldMetadataSlot } from "../relay-scheduling";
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
    await executeAria2RelayDownload({ taskId, server, urls: ["https://fixture.invalid/item.iso"], targetPath: "/drive", fileName: null, maxSpeedKb: null, userId: id, stagedHttp: false, claim: { id: job.id, workerId: id, attempts: 1 } });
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
    if (io.directory) await rm(io.directory, { recursive: true, force: true });
  });

  it("marks the transfer dispatched and in progress", async () => {
    io.duringLaunch = async () => {};
    const task = await launch("running");
    expect(task).toMatchObject({ status: "RUNNING", progress: encodeStructuredMessage({ code: "backend.downloads.progress.relayInProgress" }),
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
    expect(task).toMatchObject({ status: "PENDING", aria2Gid: expect.stringMatching(/^[a-f0-9]{16}$/), progress: encodeStructuredMessage({ code: "apiDownloads.paused" }),
      transferManifest: { phase: "dispatched", deadline: expect.any(Number), pausedUntil } });
  });

  it("yields to an expired relay lease only while a replacement can still claim it", async () => {
    const receipt = { phase: "dispatched", deadline: Date.now() + 7_200_000 };
    const url = "magnet:?xt=urn:btih:" + "a".repeat(40);
    async function running(aria2Gid: string) {
      const task = await prisma.downloadTask.create({ data: {
        teamId: id, createdBy: id, serverId: id, directStorageNodeId: id, relayMode: true,
        targetPath: "/drive", url, aria2Gid, transferManifest: receipt, status: "RUNNING",
      } });
      const job = await enqueueDownloadExecutionJob({ taskId: task.id, mode: "aria2_relay", teamId: id, userId: id });
      const claim = { id: job.id, workerId: id, attempts: 1 };
      await prisma.job.update({ where: { id: job.id }, data: {
        status: "RUNNING", workerId: id, attempts: 1, leaseExpiresAt: new Date(Date.now() + 600_000),
      } });
      return { claim, taskId: task.id, gid: aria2Gid };
    }
    const current = await running("1234567890abcdef");
    const other = await running("1234567890abcdee");
    const yieldTurn = () => yieldMetadataSlot({
      ...current, server, teamId: id, urls: [url], targetPath: "/drive", tempDir: io.directory,
      ownedGid: null, preparedManifest: null, update: args => updateClaimedDownload(current.claim, undefined, args),
    }, {
      gid: current.gid, status: "waiting", totalLength: "0", completedLength: "0", uploadLength: "0",
      downloadSpeed: "0", uploadSpeed: "0", connections: "0", numSeeders: "0",
      files: [{ index: "1", path: "[METADATA]fixture", length: "0", completedLength: "0", selected: "true", uris: [] }],
    }, receipt);
    expect(await yieldTurn()).toBe(false);
    const where = { id: other.claim.id };
    await prisma.job.update({ where, data: { attempts: 3, leaseExpiresAt: new Date(0) } });
    expect(await yieldTurn()).toBe(false);
    await prisma.job.update({ where, data: { attempts: 2 } });
    expect(await yieldTurn()).toBe(true);
    expect(await prisma.downloadTask.findUniqueOrThrow({ where: { id: current.taskId } })).toMatchObject({
      status: "RUNNING", transferManifest: { ...receipt, phase: "metadataWait" },
    });
  });
});
