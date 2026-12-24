import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const { prismaMock, listRemoteDirectoryMock, remoteStat, unlock } = vi.hoisted(() => ({
  prismaMock: {
    // The direct children of the synced directory (readDirectoryIndex), read when stale entries are pruned.
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
    storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/", server: { operatingSystem: "LINUX" } })) },
    fileEntry: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  listRemoteDirectoryMock: vi.fn(),
  remoteStat: vi.fn(),
  unlock: vi.fn(async () => {}),
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => unlock }));
vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/ssh/ssh-key-crypto", async () => (await import("@/test/ssh-key-crypto-mock")).withStoredKeyHelpers({
  decryptServerPassword: (value: string) => {
    if (value === "BROKEN CIPHER") {
      throw new Error("Unsupported state or unable to authenticate data");
    }
    return `decrypted-password:${value}`;
  },
  decryptSshPrivateKey: (value: string) => `decrypted:${value}`,
}));

vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
  listRemoteDirectory: listRemoteDirectoryMock,
  execRemoteCommand: remoteStat,
}));

import { syncSftpDirectoryEntries } from "../sftp-sync";

describe("sftp sync service", () => {
  const node = { id: "n1", name: "uploads", teamId: null, driver: "SFTP", basePath: "/data", host: null, port: null, username: null, hostKeySha256: null,
      server: { id: "s1", teamId: null, origin: "PLATFORM", agentTokenHash: null, host: "fixture", port: 22, username: "fixture", connectionType: "PASSWORD", managementMode: "DIRECT", operatingSystem: "LINUX", password: "secret", hostKeySha256: null, sshKeyId: null, sshKey: null } } as const;
  const boot = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", fsid = "76c289dcfa";
  const identity = "2:2026-11-01 00:00:00.000000000 +0000:3:2026-12-01 00:00:00.000000000 +0000";
  const v2 = "linked-sftp:v2:" + createHash("sha256").update(`${fsid}:${identity}`).digest("hex");
  const row = { id: "i1", isDeleted: false, relativePath: "uuid.png", name: "Trip to the lake.png", entryType: "FILE", size: BigInt(3), mimeType: "image/png",
    updatedAt: new Date(0), checksumSha256: "digest", storageVersion: v2 };
  const stat = `81a4:1:${identity}`;
  const output = (rows: string[], hostBoot = "-") => ({ exitCode: 0, stdout: [hostBoot, fsid, `41ed:1:${identity}`, ...rows, "VCH_STAT_END"].join("\n") });
  it.each(["unchanged", "changed size", "changed mtime", "unavailable", "missing birth time", "unchanged without birth time", "different device", "verified legacy"])("reconciles a linked image's logical name and generation: %s", async mode => {
    vi.clearAllMocks();
    const withoutBirth = identity.replace("2026-11-01 00:00:00.000000000 +0000", "-");
    const stored = mode === "verified legacy" ? { ...row, storageVersion: "linked-sftp:" + createHash("sha256").update(`${boot}\n1:${identity}`).digest("hex") }
      : mode === "unchanged without birth time" ? { ...row, storageVersion: "linked-sftp:v2:" + createHash("sha256").update(`${fsid}:${withoutBirth}`).digest("hex") } : row;
    prismaMock.fileEntry.findMany.mockResolvedValue([stored]);
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 1 });
    listRemoteDirectoryMock.mockResolvedValueOnce([{ name: row.relativePath, type: "file", size: mode === "changed size" ? 4 : 3, modifyTime: 1000 }]);
    const response = mode === "changed mtime" ? stat.replace(/0( \+0000)$/, "1$1")
      : mode.includes("birth time") ? `81a4:1:${withoutBirth}`
      : mode === "different device" ? stat.replace("81a4:1:", "81a4:9:") : stat;
    remoteStat.mockResolvedValue(mode === "unavailable" ? { exitCode: 1, stdout: "" } : output([response], boot));
    const result = await syncSftpDirectoryEntries({ node, directoryTimeoutMs: 3000 });
    if (mode.startsWith("unchanged") || ["unavailable", "missing birth time", "different device"].includes(mode)) {
      expect(result.errors.length).toBe(mode.startsWith("unchanged") ? 0 : 1);
      expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    } else if (mode === "verified legacy") {
      expect(result.errors).toEqual([]);
      expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ storageVersion: stored.storageVersion }), data: { storageVersion: v2, updatedAt: row.updatedAt } });
    } else {
      expect(result).toMatchObject({ errors: [], updated: 1 });
      expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({ where: { id: row.id, isDeleted: false, updatedAt: { equals: row.updatedAt, lt: expect.any(Date) } },
        data: expect.objectContaining({ name: "uuid.png", storageVersion: null, checksumSha256: null }) });
    }
    expect(remoteStat).toHaveBeenCalledTimes(mode === "changed size" ? 0 : 1);
  });

  it("verifies 1,000 unchanged linked images with one remote stat request per index page", async () => {
    vi.clearAllMocks();
    const rows = Array.from({ length: 1000 }, (_, i) => ({ ...row, id: `i${i}`, relativePath: `image-${i}.png` }));
    listRemoteDirectoryMock.mockResolvedValueOnce(rows.map(r => ({ name: r.relativePath, type: "file", size: 3 })));
    prismaMock.fileEntry.findMany.mockResolvedValueOnce(rows.slice(0, 500)).mockResolvedValueOnce(rows.slice(500));
    remoteStat.mockResolvedValue(output(Array<string>(500).fill(stat)));
    expect(await syncSftpDirectoryEntries({ node })).toMatchObject({ errors: [], synced: 1000, updated: 0 });
    expect(remoteStat).toHaveBeenCalledTimes(2);
    const commands = remoteStat.mock.calls.map(([input]) => input.command as string);
    expect(commands[0]).toContain("'./image-499.png'"); expect(commands[0]).not.toContain("'./image-500.png'");
    expect(commands[1]).toContain("'./image-500.png'"); expect(commands.join("")).not.toContain("boot_id");
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

  it("expires during page probing, releases the directory, and cannot clear metadata or prune after the deadline", async () => {
    vi.clearAllMocks(); vi.useFakeTimers();
    try {
      listRemoteDirectoryMock.mockImplementationOnce(async () => {
        await new Promise(done => setTimeout(done, 15));
        return [{ name: row.relativePath, type: "file", size: 3 }];
      });
      prismaMock.fileEntry.findMany.mockResolvedValueOnce([row]);
      let finish!: (out: ReturnType<typeof output>) => void;
      remoteStat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const pending = syncSftpDirectoryEntries({ node, directoryTimeoutMs: 25 });
      await vi.advanceTimersByTimeAsync(25);
      expect(await pending).toMatchObject({ partial: true, errors: [expect.stringContaining("stopped syncing")], updated: 0 });
      expect(remoteStat.mock.lastCall![0].signal.aborted).toBe(true);
      expect(unlock).toHaveBeenCalledOnce();
      finish(output([stat.replace(/0( \+0000)$/, "1$1")])); await vi.advanceTimersByTimeAsync(1);
      expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("releases the directory when reading a stale index page exceeds its remaining budget", async () => {
    vi.clearAllMocks(); vi.useFakeTimers();
    try {
      listRemoteDirectoryMock.mockResolvedValueOnce([{ name: row.relativePath, type: "file", size: 3 }]);
      prismaMock.fileEntry.findMany.mockResolvedValueOnce([row]); remoteStat.mockResolvedValueOnce(output([stat]));
      let finish!: (rows: unknown[]) => void;
      prismaMock.$queryRaw.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const pending = syncSftpDirectoryEntries({ node, directoryTimeoutMs: 25 });
      await vi.advanceTimersByTimeAsync(25);
      expect(await pending).toMatchObject({ partial: true, errors: [expect.stringContaining("stopped syncing")] });
      expect(unlock).toHaveBeenCalledOnce();
      finish([{ ...row, id: "stale", relativePath: "stale.png" }]); await vi.advanceTimersByTimeAsync(1);
      expect(prismaMock.fileEntry.deleteMany).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("forwards the server's hostKeySha256 pin into listRemoteDirectory for a node that borrows the server's endpoint", async () => {
    // The node's own copy (NODEPIN) was taken when the node was created; the server's pin is the current one.
    vi.clearAllMocks();
    const node = {
      id: "node_pin",
      name: "pinned",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: "NODEPIN",
      server: {
        teamId: null,
        id: "srv_pin", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "ENCRYPTED PASSWORD",
        hostKeySha256: "SERVERPIN",
        sshKeyId: null,
        sshKey: null,
      },
    } as const;

    listRemoteDirectoryMock.mockResolvedValueOnce([]);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 0 });

    await syncSftpDirectoryEntries({ node, recursive: false, maxDepth: 1 });

    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.20",
        hostKeySha256: "SERVERPIN",
        remotePath: "/data/files",
      }),
    );
  });

  it("syncs entries from a VPS-bound SFTP storage node into file entries", async () => {
    vi.clearAllMocks();
    const node = {
      id: "node_1",
      name: "remote",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
      server: {
        teamId: null,
        id: "srv_1", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "ENCRYPTED PASSWORD",
        hostKeySha256: null,
        sshKeyId: null,
        sshKey: null,
      },
    } as const;

    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "logs", longname: "drwxr-xr-x logs", type: "directory", size: 4096, modifyTime: 1, accessTime: 1 },
      { name: "demo.mp4", longname: "-rw-r--r-- demo.mp4", type: "file", size: 1024, modifyTime: 1, accessTime: 1 },
    ]);
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
    prismaMock.fileEntry.createMany.mockResolvedValue({ count: 2 });
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 0 });

    const result = await syncSftpDirectoryEntries({ node, recursive: false, maxDepth: 1 });

    expect(result).toEqual({ synced: 2, created: 2, updated: 0, deleted: 0, errors: [] });
    expect(listRemoteDirectoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        password: "decrypted-password:ENCRYPTED PASSWORD",
        privateKey: undefined,
        hostKeySha256: null,
        enforceHostKeyPin: true,
        remotePath: "/data/files",
      }),
    );
    // One batched insert replaces one `create` per remote entry.
    expect(prismaMock.fileEntry.createMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.createMany).toHaveBeenCalledWith({
      data: [
        {
          storageNodeId: "node_1",
          name: "logs",
          entryType: "DIRECTORY",
          mimeType: "inode/directory",
          size: null,
          isDeleted: false,
          relativePath: "logs",
        },
        {
          storageNodeId: "node_1",
          name: "demo.mp4",
          entryType: "FILE",
          mimeType: "video/mp4",
          size: BigInt(1024),
          isDeleted: false,
          relativePath: "demo.mp4",
        },
      ],
      skipDuplicates: true,
    });
  });

  it("leaves a path the unique index cannot hold out of the batch instead of failing it", async () => {
    vi.clearAllMocks();
    const node = {
      id: "node_1", name: "remote", teamId: null, driver: "SFTP", basePath: "/data/files", host: "203.0.113.20", port: 22, username: "deploy",
      hostKeySha256: null,
      server: { teamId: null, id: "srv_1", origin: "PLATFORM", agentTokenHash: null, host: "203.0.113.20", port: 22, username: "deploy", connectionType: "PASSWORD", managementMode: "DIRECT", operatingSystem: "LINUX" as const, password: "ENCRYPTED PASSWORD", hostKeySha256: null, sshKeyId: null, sshKey: null },
    } as const;
    // Nine nested folders of 240 characters make a path of about 2200 bytes: under every name limit, over what the
    // (storageNodeId, relativePath) btree entry can take. One bad entry used to fail the createMany of its whole batch.
    const folder = "d".repeat(240);
    listRemoteDirectoryMock.mockImplementation(async ({ remotePath }: { remotePath: string }) => {
      const depth = remotePath === "/data/files" ? 0 : remotePath.split(folder).length - 1;
      if (depth === 0) {
        return [
          { name: "ok.txt", longname: "-rw-r--r-- ok.txt", type: "file", size: 1, modifyTime: 1, accessTime: 1 },
          { name: folder, longname: `drwxr-xr-x ${folder}`, type: "directory", size: 0, modifyTime: 1, accessTime: 1 },
        ];
      }
      if (depth < 9) return [{ name: folder, longname: `drwxr-xr-x ${folder}`, type: "directory", size: 0, modifyTime: 1, accessTime: 1 }];
      return [];
    });
    prismaMock.fileEntry.findMany.mockResolvedValue([]);
    prismaMock.fileEntry.createMany.mockImplementation(async ({ data }: { data: Array<{ relativePath: string }> }) => ({ count: data.length }));
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 0 });

    const result = await syncSftpDirectoryEntries({ node, recursive: true, maxDepth: 12 });

    const indexed = prismaMock.fileEntry.createMany.mock.calls.flatMap(([arg]) => (arg as { data: Array<{ relativePath: string }> }).data.map((row) => row.relativePath));
    expect(indexed).toContain("ok.txt");
    expect(indexed.every((path) => Buffer.byteLength(path) <= 2000)).toBe(true);
    expect(result.errors.join(" ")).toContain("not indexed");
    expect(result.errors.join(" ")).toContain("2000 bytes");
  });

  it("indexes a whole listing with one lookup per batch and writes nothing when unchanged", async () => {
    vi.clearAllMocks();
    const node = {
      id: "node_batch",
      name: "remote",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
      server: {
        teamId: null,
        id: "srv_batch", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "secret",
        hostKeySha256: null,
        sshKeyId: null,
        sshKey: null,
      },
    } as const;

    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "a.txt", longname: "-rw-r--r-- a.txt", type: "file", size: 10, modifyTime: 1, accessTime: 1 },
      { name: "b.txt", longname: "-rw-r--r-- b.txt", type: "file", size: 20, modifyTime: 1, accessTime: 1 },
      { name: "c.txt", longname: "-rw-r--r-- c.txt", type: "file", size: 30, modifyTime: 1, accessTime: 1 },
    ]);
    prismaMock.fileEntry.findMany.mockResolvedValue([
      { id: "a", relativePath: "a.txt", isDeleted: false, name: "a.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(10) },
      { id: "b", relativePath: "b.txt", isDeleted: false, name: "b.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(20) },
      { id: "c", updatedAt: new Date(0), relativePath: "c.txt", isDeleted: false, name: "c.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(99) },
    ]);
    prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 1 });

    const result = await syncSftpDirectoryEntries({ node, recursive: false });

    expect(result).toEqual({ synced: 3, created: 0, updated: 1, deleted: 0, errors: [] });
    // One index lookup for the listing and one read of the directory's own children for the prune: no per-entry
    // lookups, no inserts.
    expect(prismaMock.fileEntry.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.createMany).not.toHaveBeenCalled();
    // Only c.txt actually changed — a and b are left untouched.
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.updateMany).toHaveBeenCalledWith({
      where: { id: "c", isDeleted: false, updatedAt: { equals: new Date(0), lt: expect.any(Date) } },
      // Another size: the checksum recorded for the old content goes with it.
      data: expect.objectContaining({ name: "c.txt", size: BigInt(30), checksumSha256: null }),
    });
  });

  it("returns a sync error instead of throwing when stored credentials cannot be decrypted", async () => {
    vi.clearAllMocks();
    const node = {
      id: "node_1",
      name: "remote",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
      server: {
        teamId: null,
        id: "srv_1", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 2222,
        username: "deploy",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "BROKEN CIPHER",
        hostKeySha256: null,
        sshKeyId: null,
        sshKey: null,
      },
    } as const;

    const result = await syncSftpDirectoryEntries({ node });

    expect(result).toEqual({
      synced: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [
        expect.stringMatching(
          /Connection credentials are unavailable|连接凭据不可用/,
        ),
      ],
    });
    expect(listRemoteDirectoryMock).not.toHaveBeenCalled();
  });

  it("preserves recycle-bin tombstones when the remote object still exists", async () => {
  vi.clearAllMocks();
  const node = {
    id: "node_1",
    name: "remote",
    teamId: null, driver: "SFTP",
    basePath: "/data/files",
    host: null,
    port: null,
    username: null,
    hostKeySha256: null,
    server: {
    teamId: null,
    id: "srv_1", origin: "PLATFORM", agentTokenHash: null,
    host: "203.0.113.20",
    port: 22,
    username: "root",
    connectionType: "PASSWORD",
    managementMode: "DIRECT",
    operatingSystem: "LINUX" as const,
    password: "secret",
    hostKeySha256: null,
    sshKeyId: null,
    sshKey: null,
    },
  } as const;
  listRemoteDirectoryMock.mockResolvedValueOnce([
    { name: "deleted.txt", longname: "-rw-r--r-- deleted.txt", type: "file", size: 12, modifyTime: 1, accessTime: 1 },
  ]);
  prismaMock.fileEntry.findMany.mockResolvedValueOnce([
    { id: "deleted_1", relativePath: "deleted.txt", isDeleted: true, name: "deleted.txt", entryType: "FILE", mimeType: "text/plain", size: BigInt(12) },
  ]);
  prismaMock.fileEntry.updateMany.mockResolvedValue({ count: 0 });

  const result = await syncSftpDirectoryEntries({ node });

  expect(result).toEqual({ synced: 1, created: 0, updated: 0, deleted: 0, errors: [] });
  expect(prismaMock.fileEntry.update).not.toHaveBeenCalled();
  expect(prismaMock.fileEntry.createMany).not.toHaveBeenCalled();
  });

  // A file removed on the remote was never deleted in the hub. Its index row is removed; it used to be
  // sent to the recycle bin, where nothing could restore it and it kept the name from being uploaded again.
  it("removes the index rows of stale entries under the synced directory, without touching the recycle bin", async () => {
    vi.clearAllMocks();
    const node = {
      id: "node_1",
      name: "remote",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
      server: {
        teamId: null,
        id: "srv_1", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "secret",
        hostKeySha256: null,
        sshKeyId: null,
        sshKey: null,
      },
    } as const;
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "live.txt", longname: "-rw-r--r-- live.txt", type: "file", size: 11, modifyTime: 1, accessTime: 1 },
    ]);
    // The listing is indexed first (nothing known yet); the prune then reads the directory's children.
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([]);
    prismaMock.$queryRaw.mockResolvedValueOnce([
      { id: "stale_1", relativePath: "team-a/old.txt", isDeleted: false, updatedAt: yesterday },
      { id: "live_1", relativePath: "team-a/live.txt", isDeleted: false, updatedAt: yesterday },
      // Already in the recycle bin: nothing to do.
      { id: "binned_1", relativePath: "team-a/binned.txt", isDeleted: true, updatedAt: yesterday },
      // Not this directory's own children: never pruned from here, whatever the query returned.
      { id: "nested_1", relativePath: "team-a/sub/keep.txt", isDeleted: false, updatedAt: yesterday },
      { id: "outside_1", relativePath: "other/old.txt", isDeleted: false, updatedAt: yesterday },
    ]);
    prismaMock.fileEntry.createMany.mockResolvedValue({ count: 1 });
    prismaMock.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    const result = await syncSftpDirectoryEntries({ node, remotePath: "team-a", recursive: false });

    expect(result).toEqual({ synced: 1, created: 1, updated: 0, deleted: 1, errors: [] });
    // The prune asks for the directory's own children. It used to page through every live row below the directory
    // (the whole node for its root) with findMany on each folder the file manager opened.
    expect(prismaMock.fileEntry.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    const pruneQuery = prismaMock.$queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
    expect(pruneQuery[0].values).toEqual(expect.arrayContaining(["node_1", "team-a/"]));
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node_1", isDeleted: false,
        // Only the row as it was read: one rewritten since is live.
        OR: [{ id: "stale_1", updatedAt: yesterday }],
        // A sync does not throw history away, nor remove a folder from under indexed children.
        versions: { none: {} }, children: { none: {} },
      },
    });
  });

  it("stops a slow remote directory scan with an actionable timeout error before indexing", async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const node = {
      id: "node_1",
      name: "remote",
      teamId: null, driver: "SFTP",
      basePath: "/data/files",
      host: null,
      port: null,
      username: null,
      hostKeySha256: null,
      server: {
        teamId: null,
        id: "srv_1", origin: "PLATFORM", agentTokenHash: null,
        host: "203.0.113.20",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        managementMode: "DIRECT",
        operatingSystem: "LINUX" as const,
        password: "secret",
        hostKeySha256: null,
        sshKeyId: null,
        sshKey: null,
      },
    } as const;
    listRemoteDirectoryMock.mockReturnValueOnce(new Promise(() => {}));

    const syncPromise = syncSftpDirectoryEntries({ node, directoryTimeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await syncPromise;
    vi.useRealTimers();

    expect(result.synced).toBe(0);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.errors).toEqual([
      "Scanning /data/files failed: Scanning /data/files exceeded 1 seconds; stopped syncing this directory",
    ]);
    expect(prismaMock.fileEntry.create).not.toHaveBeenCalled();
    expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
  });

});

describe("sftp sync pruning", () => {
  it("keeps a file indexed while its directory was being listed (B1-1)", async () => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-26T01:00:00Z"));
      const node = {
        id: "node_race", name: "remote", teamId: null, driver: "SFTP", basePath: "/data/files", host: null, port: null, username: null, hostKeySha256: null,
        server: { teamId: null, id: "srv", origin: "PLATFORM", agentTokenHash: null, host: "203.0.113.20", port: 22, username: "deploy", connectionType: "PASSWORD", managementMode: "DIRECT", operatingSystem: "LINUX" as const, password: "ENCRYPTED PASSWORD", hostKeySha256: null, sshKeyId: null, sshKey: null },
      } as const;
      type Row = { id: string; relativePath: string; isDeleted: boolean; updatedAt: Date };
      // A folder below the root: the root itself is not pruned from a listing that shows nothing.
      const rows: Row[] = [{ id: "gone", relativePath: "docs/old.txt", isDeleted: false, updatedAt: new Date("2026-10-25T00:00:00Z") }];
      // The listing is read, then another user uploads "new.txt" before the
      // prune reads the index: the listing does not have it.
      listRemoteDirectoryMock.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date("2026-10-26T01:00:05Z"));
        rows.push({ id: "fresh", relativePath: "docs/new.txt", isDeleted: false, updatedAt: new Date() });
        return [];
      });
      const matches = (row: Row, where: { id?: { in: string[] }; isDeleted?: boolean; updatedAt?: { lt: Date }; OR?: Array<{ id: string; updatedAt: Date }> }) =>
        (where.id === undefined || where.id.in.includes(row.id)) &&
        (where.isDeleted === undefined || row.isDeleted === where.isDeleted) &&
        (where.updatedAt === undefined || row.updatedAt < where.updatedAt.lt) &&
        (where.OR === undefined || where.OR.some((key) => key.id === row.id && key.updatedAt.getTime() === row.updatedAt.getTime()));
      prismaMock.fileEntry.findMany.mockImplementation(async ({ where }: { where: Parameters<typeof matches>[1] }) => rows.filter((row) => matches(row, where)).map(({ id, relativePath }) => ({ id, relativePath })));
      // The prune reads the directory's children as they are at that moment, the fresh upload included.
      prismaMock.$queryRaw.mockImplementationOnce(async () => rows.map((row) => ({ ...row })));
      // The prune removes index rows; it used to mark them deleted.
      prismaMock.fileEntry.deleteMany.mockImplementation(async ({ where }: { where: Parameters<typeof matches>[1] }) => {
        const hit = rows.filter((row) => matches(row, where));
        for (const row of hit) rows.splice(rows.indexOf(row), 1);
        return { count: hit.length };
      });
      const result = await syncSftpDirectoryEntries({ node, remotePath: "docs", recursive: false });
      expect(rows.find((row) => row.id === "gone")).toBeUndefined();
      expect(rows.find((row) => row.id === "fresh")).toMatchObject({ isDeleted: false });
      expect(prismaMock.fileEntry.updateMany).not.toHaveBeenCalled();
      expect(result.deleted).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// An SFTP account that lands in a fresh home, or a remote mount that went away, lists the node's
// root as an empty directory without any error. Pruning from that listing removed the node's whole index, and
// with it the favourites and tags that hang on the rows by cascade.
describe("sftp sync of a root that lists as empty", () => {
  const node = {
    id: "node_1", name: "remote", teamId: null, driver: "SFTP", basePath: "/data/files",
    host: null, port: null, username: null, hostKeySha256: null,
    server: {
      teamId: null, id: "srv_1", origin: "PLATFORM", agentTokenHash: null, host: "203.0.113.20", port: 22,
      username: "root", connectionType: "PASSWORD", managementMode: "DIRECT", operatingSystem: "LINUX" as const,
      password: "secret", hostKeySha256: null, sshKeyId: null, sshKey: null,
    },
  } as const;
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rootIndex = [
    { id: "a", relativePath: "a.txt", isDeleted: false, updatedAt: yesterday },
    { id: "docs", relativePath: "docs", isDeleted: false, updatedAt: yesterday },
    { id: "binned", relativePath: "binned.txt", isDeleted: true, updatedAt: yesterday },
  ];

  it("keeps the index while it has live entries, and reports why", async () => {
    vi.clearAllMocks();
    listRemoteDirectoryMock.mockResolvedValueOnce([]);
    prismaMock.$queryRaw.mockResolvedValueOnce(rootIndex);

    const result = await syncSftpDirectoryEntries({ node, recursive: false });

    expect(prismaMock.fileEntry.deleteMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ synced: 0, created: 0, updated: 0, deleted: 0 });
    expect(result.errors).toHaveLength(1);
    // The two live entries; the recycled one is not what a missing mount would cost.
    expect(result.errors[0]).toContain("2");
    expect(result.errors[0]).not.toContain("backend.storage");
  });

  it("holds nothing back when the listing only has entries the index cannot hold, as long as it has any it can", async () => {
    vi.clearAllMocks();
    // A link is not indexed: with nothing else there, the root still counts as showing nothing.
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "link", longname: "lrwxrwxrwx link", type: "other", size: 0, modifyTime: 1, accessTime: 1 },
    ]);
    prismaMock.$queryRaw.mockResolvedValueOnce(rootIndex);
    expect((await syncSftpDirectoryEntries({ node, recursive: false })).errors).toHaveLength(1);
    expect(prismaMock.fileEntry.deleteMany).not.toHaveBeenCalled();

    // One real file is back: the listing is believed again, and what it does not have is forgotten.
    vi.clearAllMocks();
    listRemoteDirectoryMock.mockResolvedValueOnce([
      { name: "a.txt", longname: "-rw-r--r-- a.txt", type: "file", size: 1, modifyTime: 1, accessTime: 1 },
    ]);
    prismaMock.fileEntry.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "docs", relativePath: "docs" }]);
    prismaMock.fileEntry.createMany.mockResolvedValue({ count: 0 });
    prismaMock.$queryRaw.mockResolvedValueOnce(rootIndex);
    prismaMock.fileEntry.deleteMany.mockResolvedValue({ count: 1 });
    const result = await syncSftpDirectoryEntries({ node, recursive: false });
    expect(result).toMatchObject({ deleted: 1, errors: [] });
    expect(prismaMock.fileEntry.deleteMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [{ id: "docs", updatedAt: yesterday }] }),
    }));
  });

  it("still empties the index of a folder below the root that was emptied", async () => {
    vi.clearAllMocks();
    listRemoteDirectoryMock.mockResolvedValueOnce([]);
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: "old", relativePath: "docs/old.txt", isDeleted: false, updatedAt: yesterday }]);
    prismaMock.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    const result = await syncSftpDirectoryEntries({ node, remotePath: "docs", recursive: false });

    expect(result).toMatchObject({ deleted: 1, errors: [] });
  });
});
