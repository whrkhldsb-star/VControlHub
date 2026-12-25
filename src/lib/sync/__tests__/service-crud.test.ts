import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";

/**
 * Tenant-scope and self-destruction guards in the sync-job CRUD layer.
 *
 * A SyncJob is a stored, executable rsync between two servers, so the two things
 * that must hold are: a caller can only name servers inside their own scope
 * (otherwise `storage:write` would be enough to rsync another team's VPS), and a
 * job can never be pointed at itself with --delete (which would wipe the
 * directory it is reading from). `@/lib/auth/team-scope` is kept real so these
 * tests pin the actual filters, not a restatement of them.
 */
const mocks = vi.hoisted(() => ({
  realpath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  prisma: {
    $queryRaw: vi.fn(async () => [{ id: "locked" }]),
    server: { findMany: vi.fn() },
    fileEntry: { findFirst: vi.fn() },
    storageNode: { findMany: vi.fn(), findFirst: vi.fn(async () => ({ id: "node" })) },
    userStorageAccess: { findMany: vi.fn(async () => []) },
    syncJob: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/ssh/client", () => ({ resolveRemoteRealPath: mocks.realpath, RemoteDanglingLinkError: class extends Error {} }));
vi.mock("@/lib/db", () => ({ prisma: { ...mocks.prisma, $transaction: (fn: (tx: typeof mocks.prisma) => unknown) => fn(mocks.prisma) } }));
vi.mock("@/lib/i18n/service-translations", () => ({ t: (key: string) => key }));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { createSyncJob, deleteSyncJob, getSyncJob, listSyncJobs, syncPathWithinRoot, updateSyncJob } = await import(
  "../service-crud"
);
const { encodeSyncRun } = await import("../run-receipt");

const operator = { userId: "u_1", roles: ["operator"] as never, currentTeamId: "team_1" };
const teamless = { userId: "u_2", roles: ["operator"] as never, currentTeamId: null };
const admin = { userId: "u_3", roles: ["admin"] as never, currentTeamId: "team_1" };
// Files, not terminals: may read and write the storage root, may not open a shell.
const storageManager = { userId: "u_4", roles: ["storage_manager"] as never, currentTeamId: "team_1" };

const baseInput = {
  name: "nightly",
  sourceServerId: "srv_a",
  sourcePath: "/data",
  targetServerId: "srv_b",
  targetPath: "/backup",
};

const jobRow = {
  id: "job_1",
  teamId: "team_1",
  status: "IDLE",
  syncType: "MIRROR",
  sourceServerId: "srv_a",
  targetServerId: "srv_b",
  sourcePath: "/data",
  targetPath: "/backup",
  deleteOrphans: false,
};

function storageNode(serverId: string, basePath = "/srv/storage") {
  return { id: serverId + "-drive", driver: "SFTP", serverId, teamId: "team_1", basePath, host: null, port: null, username: null, hostKeySha256: null,
    server: { id: serverId, teamId: "team_1", host: serverId, port: 22, username: "fixture", password: encryptServerPassword("fixture"),
      connectionType: "PASSWORD", managementMode: "SSH", operatingSystem: "LINUX", sshKey: null, hostKeySha256: null } };
}

describe("sync job CRUD scoping", () => {
  it("checks Windows capability on SSH-authorized creates and changes", async () => {
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv_a", operatingSystem: "WINDOWS" }, { id: "srv_b", operatingSystem: "LINUX" }]);
    mocks.prisma.syncJob.findFirst.mockResolvedValue(jobRow);
    await expect(createSyncJob({ ...baseInput, session: admin })).rejects.toThrow("linuxOnly");
    await expect(updateSyncJob("job_1", { name: "updated" }, admin)).rejects.toThrow("linuxOnly");
    expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
  });

  it("checks history against its original paths and redacts legacy diagnostics", async () => {
    const scope = { ...baseInput, sourcePath: "/drive/new", targetPath: "/drive/new" };
    const session = { ...storageManager, permissions: ["storage:read"] as never };
    mocks.prisma.storageNode.findMany.mockResolvedValue(["srv_a", "srv_b"].map(serverId => ({
      serverId, basePath: "/drive", accessGrants: [{ pathPrefix: "new", canRead: true }],
    })));
    mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, ...scope, lastSyncResult: "/drive/old", syncLogs: [
      { id: "hidden", errorMessage: encodeSyncRun({ scope: { ...scope, sourcePath: "/drive/old" }, error: "/drive/old" }) },
      { id: "legacy", errorMessage: "/drive/old" },
      { id: "visible", errorMessage: encodeSyncRun({ scope, error: "/drive/new" }) },
    ] });
    expect(await getSyncJob("job_1", session)).toMatchObject({ lastSyncResult: null, syncLogs: [
      { id: "legacy", errorMessage: null }, { id: "visible", errorMessage: "/drive/new" },
    ] });
  });

  it("shows a pending stop whatever the viewer may read of the run history, and nothing of a job they may not see", async () => {
    const scope = { ...baseInput, sourcePath: "/drive/new", targetPath: "/drive/new" };
    const session = { ...storageManager, permissions: ["storage:read"] as never };
    mocks.prisma.storageNode.findMany.mockResolvedValue(["srv_a", "srv_b"].map(serverId => ({
      serverId, basePath: "/drive", accessGrants: [{ pathPrefix: "new", canRead: true }],
    })));
    const cancelRequestedAt = new Date("2026-12-19T08:00:00.000Z");
    const running = { ...jobRow, ...scope, status: "RUNNING", cancelRequestedAt, lastSyncResult: "/drive/old", syncLogs: [
      { id: "hidden", errorMessage: encodeSyncRun({ scope: { ...scope, sourcePath: "/drive/old" }, result: "/drive/old" }) },
    ] };
    mocks.prisma.syncJob.findFirst.mockResolvedValue(running);
    mocks.prisma.syncJob.findMany.mockResolvedValue([running]);
    expect(await getSyncJob("job_1", session)).toMatchObject({ lastSyncResult: null, cancelRequestedAt, syncLogs: [] });
    expect((await listSyncJobs(session)).jobs).toMatchObject([{ lastSyncResult: null, cancelRequestedAt }]);

    const outOfReach = { ...running, sourcePath: "/drive/old" };
    mocks.prisma.syncJob.findFirst.mockResolvedValue(outOfReach);
    mocks.prisma.syncJob.findMany.mockResolvedValue([outOfReach]);
    expect(await getSyncJob("job_1", session)).toBeNull();
    expect((await listSyncJobs(session)).jobs).toEqual([]);
  });

  beforeEach(() => {
    for (const stub of [
      mocks.prisma.server.findMany,
      mocks.prisma.storageNode.findMany,
      mocks.prisma.syncJob.create,
      mocks.prisma.syncJob.findMany,
      mocks.prisma.syncJob.findFirst,
      mocks.prisma.syncJob.deleteMany,
      mocks.prisma.syncJob.updateMany,
    ]) {
      stub.mockReset();
    }
    mocks.realpath.mockImplementation(async ({ remotePath }) => remotePath);
    mocks.prisma.fileEntry.findFirst.mockReset().mockResolvedValue(null);
    mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv_a" }, { id: "srv_b" }]);
    mocks.prisma.storageNode.findMany.mockResolvedValue([
      storageNode("srv_a"),
      storageNode("srv_b"),
    ]);
    mocks.prisma.syncJob.create.mockResolvedValue({ ...jobRow });
    mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow });
    mocks.prisma.syncJob.deleteMany.mockResolvedValue({ count: 1 });
    mocks.prisma.syncJob.updateMany.mockResolvedValue({ count: 1 });
  });

  describe("createSyncJob", () => {
    it("writes no job when a server has left the job's customer by the time it is locked", async () => {
      mocks.prisma.$queryRaw.mockResolvedValueOnce([{ id: "srv_a" }]).mockResolvedValueOnce([]);
      await expect(createSyncJob({ ...baseInput, session: operator })).rejects.toThrow(/outside/);
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("resolves both endpoints under the caller's server scope", async () => {
      await createSyncJob({ ...baseInput, session: operator });
      expect(mocks.prisma.server.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["srv_a", "srv_b"] }, AND: [{ teamId: "team_1" }, { team: { deletedAt: null }, OR: [
          { userAccess: { none: { userId: "u_1" } } },
          { userAccess: { some: { userId: "u_1", canConnect: true } } },
        ] }] },
        select: { id: true, operatingSystem: true },
      });
    });

    it("allows a read-only source and write-only destination, and requires delete access only for a deleting mirror", async () => {
      const session = { ...storageManager, permissions: ["storage:read", "storage:write", "storage:delete"] as never };
      const allowed = (id: string, read: boolean, write: boolean) => ({ id, pathPrefix: "", canRead: read, canWrite: write, canDelete: false, quotaBytes: null, maxFileBytes: null });
      vi.mocked(mocks.prisma.userStorageAccess.findMany).mockImplementation((async ({ where }: { where: { storageNodeId: string } }) =>
        [allowed(where.storageNodeId, where.storageNodeId === "srv_a-drive", where.storageNodeId === "srv_b-drive")]) as never);
      const input = { ...baseInput, sourcePath: "/srv/storage/source", targetPath: "/srv/storage/dest", session };
      try {
        await expect(createSyncJob({ ...input, syncType: "BACKUP" })).resolves.toBeDefined();
        // A mirror that does not delete needs no delete access on its target, and is stored as such.
        await expect(createSyncJob({ ...input, syncType: "MIRROR" })).resolves.toBeDefined();
        expect(mocks.prisma.syncJob.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ syncType: "MIRROR", deleteOrphans: false }) }));
        await expect(createSyncJob({ ...input, syncType: "MIRROR", deleteOrphans: true })).rejects.toThrow();
        expect(mocks.prisma.syncJob.create).toHaveBeenCalledTimes(2);
      } finally { mocks.prisma.userStorageAccess.findMany.mockResolvedValue([]); }
    });

    it("refuses when an endpoint is outside the caller's scope", async () => {
      // Only one of the two ids came back — the other belongs to another team.
      mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv_a" }]);

      await expect(createSyncJob({ ...baseInput, session: operator })).rejects.toThrow(
        /outside your customer scope/,
      );
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("gives a teamless session no server scope to work with", async () => {
      mocks.prisma.server.findMany.mockResolvedValue([]);
      await expect(createSyncJob({ ...baseInput, session: teamless })).rejects.toThrow();
      expect(mocks.prisma.server.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["srv_a", "srv_b"] }, teamId: { in: [] }, AND: { teamId: { in: [] } } },
        select: { id: true, operatingSystem: true },
      });
    });

    it("limits an administrator to the servers of the selected customer", async () => {
      await createSyncJob({ ...baseInput, session: admin });
      expect(mocks.prisma.server.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["srv_a", "srv_b"] }, teamId: "team_1", team: { deletedAt: null } },
        select: { id: true, operatingSystem: true },
      });
    });

    it("asks an administrator viewing all customers to pick a customer first", async () => {
      await expect(createSyncJob({ ...baseInput, session: { ...admin, currentTeamId: null } })).rejects.toThrow();
    });

    it("stamps the caller's team on the new job", async () => {
      await createSyncJob({ ...baseInput, session: operator });
      expect(mocks.prisma.syncJob.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ teamId: "team_1" }) }),
      );
    });

    it("refuses a job that syncs one path onto itself", async () => {
      await expect(
        createSyncJob({
          ...baseInput,
          targetServerId: "srv_a",
          targetPath: "/data/",
          session: operator,
        }),
      ).rejects.toThrow();
      expect(mocks.prisma.server.findMany).not.toHaveBeenCalled();
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("refuses a job with no endpoints at all", async () => {
      await expect(
        createSyncJob({ ...baseInput, sourceServerId: "", targetServerId: "", session: operator }),
      ).rejects.toThrow();
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("forces deleteOrphans off for a BIDIRECTIONAL job", async () => {
      await createSyncJob({ ...baseInput, syncType: "BIDIRECTIONAL", deleteOrphans: true, session: operator });
      expect(mocks.prisma.syncJob.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ deleteOrphans: false }) }),
      );
    });
  });

  describe("endpoints of a caller without server:ssh", () => {
    // rsync runs as the server's SSH user anywhere on the machine, the reach of a terminal: a caller who may not
    // open one there is confined to the storage root its storage:write already covers.
    it("lets a caller with server:ssh sync paths outside managed storage", async () => {
      await createSyncJob({ ...baseInput, sourcePath: "/etc", targetPath: "/var/backups/etc", session: operator });
      expect(mocks.prisma.fileEntry.findFirst).not.toHaveBeenCalled();
      expect(mocks.prisma.syncJob.create).toHaveBeenCalled();
    });

    it("lets a storage manager sync paths inside both servers' storage roots", async () => {
      await createSyncJob({ ...baseInput, sourcePath: "/srv/storage/photos", targetPath: "/srv/storage/", session: storageManager });
      expect(mocks.prisma.storageNode.findMany).toHaveBeenCalledWith({
        where: { driver: { in: ["SFTP"] }, serverId: { in: ["srv_a", "srv_b"] }, teamId: "team_1", team: { deletedAt: null } },
        select: expect.objectContaining({ driver: true, server: expect.any(Object), host: true, port: true, basePath: true }),
      });
      expect(mocks.prisma.syncJob.create).toHaveBeenCalled();
    });

    it("rejects a lexical child whose actual directory differs from the grant", async () => {
      mocks.realpath.mockImplementation(async ({ remotePath }) => remotePath.endsWith("/linked") ? "/different" : remotePath);
      await expect(createSyncJob({ ...baseInput, sourcePath: "/srv/storage", targetPath: "/srv/storage/linked", session: storageManager }))
        .rejects.toThrow("remotePathLeavesNodeRoot");
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it.each([{ host: "another-endpoint" }, { port: 2222 }, { username: "other-account" }])("refuses a drive with an independent SSH endpoint %o", async override => {
      mocks.prisma.storageNode.findMany.mockResolvedValue([storageNode("srv_a"), { ...storageNode("srv_b"), ...override }]);
      await expect(createSyncJob({ ...baseInput, sourcePath: "/srv/storage/a", targetPath: "/srv/storage/b", session: storageManager }))
        .rejects.toThrow("connectionChanged");
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it.each(["srv_a", "srv_b"])("checks recycle-bin ancestors and descendants on %s", async blocked => {
      for (const kind of ["in", "startsWith"]) {
        mocks.prisma.fileEntry.findFirst.mockImplementation(async ({ where }) =>
          where.storageNodeId === blocked + "-drive" && where.relativePath?.[kind] ? { id: "deleted" } : null);
        await expect(createSyncJob({ ...baseInput, sourcePath: "/srv/storage/a", targetPath: "/srv/storage/b", session: storageManager }))
          .rejects.toThrow();
      }
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("checks the entire node for recycled entries when syncing its root or a parent", async () => {
      mocks.prisma.fileEntry.findFirst.mockImplementation(async ({ where }) =>
        where.storageNodeId === "srv_b-drive" && !where.relativePath ? { id: "deleted" } : null);
      for (const targetPath of ["/srv/storage", "/srv"]) {
        await expect(createSyncJob({ ...baseInput, syncType: "BACKUP", targetPath, session: operator }))
          .rejects.toThrow("destinationHeldByRecycleBin");
      }
    });

    it("refuses a storage manager an endpoint outside the storage root, or one it cannot place", async () => {
      for (const targetPath of ["/opt/elsewhere", "/srv/storage-other", "/srv/storage/../secrets", "photos"]) {
        await expect(createSyncJob({ ...baseInput, sourcePath: "/srv/storage/photos", targetPath, session: storageManager }))
          .rejects.toThrow(/backend\.sync\.endpointOutsideStorageRoot/);
      }
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("refuses a storage manager a server that has no storage root", async () => {
      mocks.prisma.storageNode.findMany.mockResolvedValue([storageNode("srv_a")]);
      await expect(createSyncJob({ ...baseInput, sourcePath: "/srv/storage/photos", targetPath: "/srv/storage", session: storageManager }))
        .rejects.toThrow(/backend\.sync\.endpointNeedsSshPermission/);
    });

    it("goes by the session's effective permissions when it carries them", async () => {
      const confined = { ...operator, permissions: ["storage:write"] as never };
      await expect(createSyncJob({ ...baseInput, sourcePath: "/home/app", session: confined })).rejects.toThrow(/endpointOutsideStorageRoot/);
      const unconfined = { ...storageManager, permissions: ["storage:write", "server:ssh"] as never };
      await createSyncJob({ ...baseInput, sourcePath: "/home/app", session: unconfined });
      expect(mocks.prisma.syncJob.create).toHaveBeenCalledTimes(1);
    });

    it("expands the deployment placeholder in a storage root", async () => {
      mocks.prisma.storageNode.findMany.mockResolvedValue([
        storageNode("srv_a", "/srv/${APP_SLUG:-vcontrolhub}/files"),
        storageNode("srv_b", "/srv/${APP_SLUG:-vcontrolhub}/files"),
      ]);
      await createSyncJob({ ...baseInput, sourcePath: "/srv/vcontrolhub/files/a", targetPath: "/srv/vcontrolhub/files/b", session: storageManager });
      expect(mocks.prisma.syncJob.create).toHaveBeenCalled();
    });

    it("refuses edits when the current paths are outside the editor's roots", async () => {
      await expect(updateSyncJob("job_1", { targetPath: "/opt/elsewhere" }, storageManager)).rejects.toThrow(/syncJobNotFound/);
      await expect(updateSyncJob("job_1", { name: "renamed" }, storageManager)).rejects.toThrow(/syncJobNotFound/);
      expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
    });

    it("decides containment on normalized absolute paths only", () => {
      expect(syncPathWithinRoot("/srv/storage", "/srv/storage/")).toBe(true);
      expect(syncPathWithinRoot("/srv/storage/a/../b", "/srv/storage")).toBe(true);
      expect(syncPathWithinRoot("/srv/storage2", "/srv/storage")).toBe(false);
      expect(syncPathWithinRoot("/srv/storage/../etc", "/srv/storage")).toBe(false);
      expect(syncPathWithinRoot("storage/a", "/srv/storage")).toBe(false);
      expect(syncPathWithinRoot("/anything", "/")).toBe(true);
    });
  });

  describe("read paths", () => {
    it("scopes a single job to the caller's team", async () => {
      await getSyncJob("job_1", operator);
      expect(mocks.prisma.syncJob.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: "job_1", teamId: "team_1", sourceServer: expect.any(Object), targetServer: expect.any(Object) }) }),
      );
    });

    it("quarantines legacy teamless jobs from a teamless session", async () => {
      await getSyncJob("job_1", teamless);
      const where = mocks.prisma.syncJob.findFirst.mock.calls[0]?.[0]?.where as Record<string, unknown>;
      // Not `{ teamId: null }`: an unassigned job is quarantined, not shared.
      expect(where).toMatchObject({ id: "job_1", teamId: { in: [] }, AND: { teamId: { in: [] } } });
    });

    it("never hands SSH credentials to the display query", async () => {
      await getSyncJob("job_1", operator);
      const include = mocks.prisma.syncJob.findFirst.mock.calls[0]?.[0]?.include as Record<string, any>;
      expect(include.sourceServer.select.sshKey).toBeUndefined();
      expect(include.sourceServer).not.toHaveProperty("include");
      expect(include.targetServer).not.toHaveProperty("include");
    });

    it("scopes the list query too", async () => {
      mocks.prisma.syncJob.findMany.mockResolvedValue([]);
      await listSyncJobs(operator);
      expect(mocks.prisma.syncJob.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ teamId: "team_1", sourceServer: expect.any(Object), targetServer: expect.any(Object) }) }),
      );
    });
  });

  describe("deleteSyncJob", () => {
    it("404s a job outside the caller's team before deleting anything", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue(null);
      await expect(deleteSyncJob("job_other", operator)).rejects.toThrow();
      expect(mocks.prisma.syncJob.deleteMany).not.toHaveBeenCalled();
    });

    it("refuses to delete a RUNNING job", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, status: "RUNNING" });
      await expect(deleteSyncJob("job_1", operator)).rejects.toThrow();
      expect(mocks.prisma.syncJob.deleteMany).not.toHaveBeenCalled();
    });

    it("re-applies both the status and the team filter in the delete itself", async () => {
      await deleteSyncJob("job_1", operator);
      expect(mocks.prisma.syncJob.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "job_1", status: { not: "RUNNING" }, teamId: "team_1", sourceServer: expect.any(Object), targetServer: expect.any(Object) }),
      });
    });

    it("reports a lost race instead of a silent success", async () => {
      mocks.prisma.syncJob.deleteMany.mockResolvedValue({ count: 0 });
      await expect(deleteSyncJob("job_1", operator)).rejects.toThrow();
    });
  });

  describe("updateSyncJob", () => {
    it("404s a job outside the caller's team before updating anything", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue(null);
      await expect(updateSyncJob("job_other", { name: "x" }, operator)).rejects.toThrow();
      expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
    });

    it("refuses a PATCH that would make source and target the same path", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, targetServerId: "srv_a" });
      await expect(updateSyncJob("job_1", { targetPath: "/data" }, operator)).rejects.toThrow();
      expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
    });

    it("revalidates the other endpoint after losing a concurrent edit", async () => {
      const job = { ...jobRow, targetServerId: jobRow.sourceServerId, updatedAt: new Date() };
      mocks.prisma.syncJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce({ ...job, sourcePath: "/new" });
      mocks.prisma.server.findMany.mockResolvedValue([{ id: jobRow.sourceServerId }]);
      mocks.prisma.syncJob.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(updateSyncJob(job.id, { targetPath: "/new/copy" }, operator)).rejects.toMatchObject({ status: 400 });
      expect(mocks.prisma.syncJob.updateMany).toHaveBeenCalledTimes(1);
    });

    it("refuses to return endpoints hidden on the post-update read", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValueOnce(jobRow).mockResolvedValueOnce(null);
      await expect(updateSyncJob(jobRow.id, { name: "edited" }, operator)).rejects.toMatchObject({ status: 404 });
      expect(mocks.prisma.syncJob.findFirst.mock.lastCall?.[0].where).toMatchObject({
        sourceServer: { is: expect.any(Object) }, targetServer: { is: expect.any(Object) },
      });
    });

    it("writes only the provided fields and clears the schedule on null", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, createdBy: "u_1" });
      await updateSyncJob("job_1", { schedule: null, name: "renamed" }, operator);
      expect(mocks.prisma.syncJob.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: "job_1", teamId: "team_1", sourcePath: jobRow.sourcePath, targetPath: jobRow.targetPath }),
        data: { name: "renamed", schedule: null },
      });
    });

    it("refuses an editor who cannot reach both of the job's servers", async () => {
      // The editor's own server scope, not the job's team, decides: a member barred from srv_b sees only srv_a.
      mocks.prisma.server.findMany.mockResolvedValue([{ id: "srv_a" }]);
      await expect(updateSyncJob("job_1", { sourcePath: "/home/u/keys" }, operator)).rejects.toThrow();
      await expect(updateSyncJob("job_1", { name: "renamed" }, operator)).rejects.toThrow();
      expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
    });

    it("makes whoever changes what or when a job copies its creator, so scheduled runs act with the editor's rights", async () => {
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, createdBy: "u_owner" });
      await updateSyncJob("job_1", { targetPath: "/backup/other", schedule: "every 15m" }, operator);
      expect(mocks.prisma.syncJob.updateMany.mock.calls[0]?.[0]?.data).toMatchObject({ createdBy: "u_1" });
      mocks.prisma.syncJob.updateMany.mockClear();
      await updateSyncJob("job_1", { name: "renamed" }, operator);
      expect(mocks.prisma.syncJob.updateMany.mock.calls[0]?.[0]?.data).not.toHaveProperty("createdBy");
    });

    it("recomputes deleteOrphans when the sync type changes", async () => {
      await updateSyncJob("job_1", { syncType: "BIDIRECTIONAL", deleteOrphans: true }, operator);
      const data = mocks.prisma.syncJob.updateMany.mock.calls[0]?.[0]?.data as Record<string, unknown>;
      expect(data.deleteOrphans).toBe(false);
      expect(data.syncType).toBe("BIDIRECTIONAL");
    });

    it("404s when the row vanished between the read and the write", async () => {
      mocks.prisma.syncJob.updateMany.mockResolvedValue({ count: 0 });
      await expect(updateSyncJob("job_1", { name: "x" }, operator)).rejects.toThrow();
    });
  });

  describe("system directories as the target of a deleting sync", () => {
    // A deleting MIRROR removes what the source lacks; pointed at "/" or "/etc" it emptied the machine's system
    // directory (the source only had to be non-empty).
    it.each(["/", "/etc", "/etc/", "/usr", "/var", "/etc/../etc", "/root"])("refuses %s for a deleting MIRROR job", async (targetPath) => {
      await expect(createSyncJob({ ...baseInput, deleteOrphans: true, targetPath })).rejects.toThrow("backend.sync.deleteTargetIsSystemDirectory");
      expect(mocks.prisma.syncJob.create).not.toHaveBeenCalled();
    });

    it("refuses the same target for a job that opts into deleting, but not for one that does not", async () => {
      await expect(createSyncJob({ ...baseInput, syncType: "BACKUP", deleteOrphans: true, targetPath: "/etc" })).rejects.toThrow("backend.sync.deleteTargetIsSystemDirectory");
      await expect(createSyncJob({ ...baseInput, syncType: "BACKUP", deleteOrphans: false, targetPath: "/etc" })).resolves.toBeDefined();
    });

    it("allows a directory below a system one, and refuses an update that points a deleting job at one", async () => {
      await expect(createSyncJob({ ...baseInput, deleteOrphans: true, targetPath: "/etc/nginx/conf.d" })).resolves.toBeDefined();
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, deleteOrphans: true });
      await expect(updateSyncJob("job_1", { targetPath: "/usr" }, operator)).rejects.toThrow("backend.sync.deleteTargetIsSystemDirectory");
      expect(mocks.prisma.syncJob.updateMany).not.toHaveBeenCalled();
      // Turning deletion on for a job already aimed there is refused as well.
      mocks.prisma.syncJob.findFirst.mockResolvedValue({ ...jobRow, syncType: "BACKUP", targetPath: "/var" });
      await expect(updateSyncJob("job_1", { deleteOrphans: true }, operator)).rejects.toThrow("backend.sync.deleteTargetIsSystemDirectory");
    });
  });
});
