import { auditUserAction } from "@/lib/auth/audit-log";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
  symlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionPayload } from "@/lib/auth/session";
import { apiCopy } from "@/lib/i18n/api-copy";
import { closeSshPool } from "@/lib/ssh/client";
import { FileOperationUncertainError } from "@/lib/storage";

const mocks = vi.hoisted(() => ({
  first: vi.fn(),
  unique: vi.fn(),
  many: vi.fn(),
  upsert: vi.fn(),
  access: vi.fn(),
  capabilities: vi.fn(),
  releaseQuota: vi.fn(),
  releaseLock: vi.fn(),
  lock: vi.fn(),
  snapshot: vi.fn(),
  getFileChannel: vi.fn(),
  callFileAgent: vi.fn(),
}));
vi.mock("@/lib/storage/agent-file-queue", () => ({
  getFileChannel: mocks.getFileChannel, callFileAgent: mocks.callFileAgent,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run({ fileEntry: { upsert: mocks.upsert } }),
    fileEntry: {
      findFirst: (query: { where: { isDeleted?: boolean; relativePath?: { in?: string[]; equals?: string; mode?: string } } }) => {
        if (query.where.isDeleted) {
          const insensitive = query.where.relativePath?.mode === "insensitive";
          const wanted = query.where.relativePath?.in ?? [];
          if (insensitive) {
            const set = new Set(wanted.map((name) => name.toLowerCase()));
            return [...index.values()].find((entry) => entry.isDeleted && set.has(entry.relativePath.toLowerCase())) ?? null;
          }
          return wanted.map((name) => index.get(name)).find((entry) => entry?.isDeleted) ?? null;
        }
        if (query.where.relativePath?.in?.length === 1) {
          const target = query.where.relativePath.in[0]!;
          const insensitive = query.where.relativePath.mode === "insensitive";
          const matches = [...index.values()].filter((entry) =>
            insensitive ? entry.relativePath.toLowerCase() === target.toLowerCase() : entry.relativePath === target,
          );
          return matches.find((entry) => entry.isDeleted) ?? matches[0] ?? null;
        }
        return mocks.first(query);
      },
      findUnique: mocks.unique,
      findMany: mocks.many,
      upsert: mocks.upsert,
    },
    storageNode: { findUnique: async () => ({ driver: "LOCAL", basePath: root, server: null }) },
  },
}));
vi.mock("@/lib/auth/team-scope", () => ({
  activeCustomerTeamWhere: () => ({ teamId: "team" }),
}));
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage")>(),
  assertStorageAccess: mocks.access,
  lockStorageWriteAccess: mocks.access,
  releaseStorageQuotaGuard: mocks.releaseQuota,
  getStorageAccessCapabilities: mocks.capabilities,
  getStorageAccessCapabilityKey: (input: { storageNodeId: string; relativePath?: string | null }) =>
    `${input.storageNodeId}:${input.relativePath ?? ""}`,
  lockStorageOperation: mocks.lock,
  snapshotFileVersionBeforeOverwrite: mocks.snapshot,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: async () => async () => {},
}));
import { copyFileEntry, copyCandidateName } from "../copy-operation";
import { copyItems } from "../copy-items";
import { copyWorkspace } from "../copy-workspace";
let root: string;
const session = { userId: "user", currentTeamId: "team" } as SessionPayload;
type Entry = {
  id: string;
  relativePath: string;
  name: string;
  entryType: "FILE" | "DIRECTORY";
  isDeleted: boolean;
  mimeType?: string;
};
let index: Map<string, Entry>;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(os.tmpdir(), "vch-copy-test-"));
  const source: Entry = {
    id: "source",
    relativePath: "source.txt",
    name: "source.txt",
    entryType: "FILE",
    isDeleted: false,
    mimeType: "text/plain",
  };
  index = new Map([[source.relativePath, source]]);
  mocks.first.mockResolvedValue({
    ...source,
    storageNodeId: "node",
    storageNode: { id: "node", driver: "LOCAL", basePath: root, teamId: "team" },
  });
  mocks.unique.mockImplementation(
    async ({ where }) =>
      index.get(where.storageNodeId_relativePath.relativePath) ?? null,
  );
  mocks.many.mockImplementation(async ({ where }: { where?: { relativePath?: { in?: string[]; mode?: string } } }) => {
    // The copy loop now prefetches indexed occupants in one paged findMany
    // instead of one findUnique per destination — serve it from the index map.
    const wanted = where?.relativePath?.in;
    if (!wanted) return [];
    const insensitive = where?.relativePath?.mode === "insensitive";
    const wantedSet = new Set(insensitive ? wanted.map((p) => p.toLowerCase()) : wanted);
    return [...index.values()]
      .filter((entry) => wantedSet.has(insensitive ? entry.relativePath.toLowerCase() : entry.relativePath))
      .map((entry) => ({
        id: entry.id,
        relativePath: entry.relativePath,
        entryType: entry.entryType,
        isDeleted: entry.isDeleted,
      }));
  });
  // Default capability answer: everything readable/writable/deletable. Tests
  // that exercise the batched pre-flight override this per key.
  mocks.capabilities.mockImplementation(
    async ({ targets }: { targets: Array<{ storageNodeId: string; relativePath?: string | null }> }) =>
      new Map(
        targets.map((target) => [
          `${target.storageNodeId}:${target.relativePath ?? ""}`,
          { canRead: true, canWrite: true, canDelete: true },
        ]),
      ),
  );
  mocks.upsert.mockImplementation(async ({ create, update }) => {
    const entry = {
      ...(index.get(create.relativePath) ?? {
        ...create,
        id: create.relativePath,
        isDeleted: false,
      }),
      ...update,
    };
    index.set(create.relativePath, entry);
    return entry;
  });
  mocks.access.mockResolvedValue({ allowed: true, signal: new AbortController().signal, assertHeld: vi.fn() });
  mocks.lock.mockResolvedValue(mocks.releaseLock);
  await writeFile(path.join(root, "source.txt"), "source bytes");
  await mkdir(path.join(root, "destination"));
});
afterEach(async () => {
  await closeSshPool();
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!process.env.VCH_TEST_SSH_CONFIG)("copyFileEntry over isolated OpenSSH SFTP", () => {
  async function testSftpNode() {
    const server = JSON.parse(await readFile(process.env.VCH_TEST_SSH_CONFIG!, "utf8"));
    expect(server.host).toBe("127.0.0.1");
    expect(server.port).not.toBe(22);
    const teamId = session.currentTeamId;
    return {
      id: "node", driver: "SFTP", basePath: root, teamId,
      server: { ...server, teamId, sshKey: server.sshKey ? { ...server.sshKey, teamId } : null },
    };
  }
  it("preserves remote bytes across copy, rename conflict and overwrite", async () => {
    const source = await mocks.first();
    mocks.first.mockResolvedValue({ ...source, storageNode: await testSftpNode() });
    const copied = await copy();
    expect(await readFile(path.join(root, copied.path), "utf8")).toBe("source bytes");
    const renamed = await copy();
    expect(renamed.path).toBe("destination/source (1).txt");
    expect((await copy("skip")).skipped).toBe(true);
    await writeFile(path.join(root, "source.txt"), "new remote bytes");
    await copy("overwrite");
    expect(await readFile(path.join(root, "destination/source.txt"), "utf8")).toBe("new remote bytes");
    expect(await readFile(path.join(root, renamed.path), "utf8")).toBe("source bytes");
    expect((await readdir(path.join(root, "destination"))).some((name) => name.startsWith(".vch-"))).toBe(false);
  }, 30000);
  it("keeps remote directory creation unconfirmed if indexing fails", async () => {
    await mkdir(path.join(root, "folder"));
    mocks.first.mockResolvedValue({ id: "source", storageNodeId: "node", relativePath: "folder", name: "folder", entryType: "DIRECTORY", storageNode: await testSftpNode() });
    mocks.upsert.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(copy()).rejects.toBeInstanceOf(FileOperationUncertainError);
    expect(await readdir(path.join(root,"destination"))).toEqual(["folder"]);
    expect(index.has("destination/folder")).toBe(false);
  });
  it("copies remote nested files and empty directories", async () => {
    await mkdir(path.join(root, "folder/empty"), { recursive: true });
    await writeFile(path.join(root, "folder/proof.bin"), Buffer.from([0, 255, 128, 1]));
    mocks.first.mockResolvedValue({ id: "source", storageNodeId: "node", relativePath: "folder", name: "folder", entryType: "DIRECTORY", storageNode: await testSftpNode() });
    expect((await copy()).copied).toBe(3);
    expect(await readFile(path.join(root, "destination/folder/proof.bin"))).toEqual(Buffer.from([0, 255, 128, 1]));
    expect(await readdir(path.join(root, "destination/folder/empty"))).toEqual([]);
  }, 30000);
});
const copy = (policy: "rename" | "skip" | "overwrite" = "rename") =>
  copyFileEntry({
    session,
    fileEntryId: "source",
    targetDir: "destination",
    policy,
  });

it("refuses two source names that would overwrite each other on a case-insensitive target before writing either", async () => {
  const { storageNode } = await mocks.first();
  const writeFile = vi.fn(async () => undefined);
  const items = ["docs/Notes", "docs/notes"].map(path => ({ path, directory: false }));
  await expect(copyItems({
    session, node: storageNode, sourcePath: "docs", caseInsensitive: true, keyOf: name => name.toLowerCase(), policy: "overwrite",
  }, { root: "inbox", local: true, physicalExists: async () => false }, items, { copied: 0 }, writeFile))
    .rejects.toThrow(apiCopy("apiCopy.files.op.repeated"));
  expect(writeFile).not.toHaveBeenCalled();
});

it("fences Agent copy handoff while allowing private stage cleanup after cancellation", async () => {
  const controller = new AbortController();
  const node = { id: "node", driver: "AGENT", basePath: "/", host: null, port: null, username: null, hostKeySha256: null, server: null };
  const workspace = copyWorkspace(node, "target", controller.signal);
  mocks.getFileChannel.mockResolvedValue({ id: "channel" });
  mocks.callFileAgent.mockResolvedValue({ offset: 4 });
  await workspace.stage("source");
  const guard = mocks.callFileAgent.mock.calls[0]![3];
  expect(guard).toBeTypeOf("function");
  const promotion = workspace.promote();
  controller.abort(new Error("lost while awaiting channel"));
  await expect(promotion).rejects.toThrow("lost while awaiting channel");
  expect(guard).toThrow("lost while awaiting channel");
  await workspace.dropStage();
  expect(mocks.callFileAgent.mock.calls.map(call => call[2].step)).toEqual(["stage", "drop-stage"]);
});

it("requires a complete SFTP directory before filtering members and writing the copy", async () => {
  const remote = await import("@/lib/storage");
  const ssh = await import("@/lib/ssh/client");
  const resolve = vi.spyOn(remote, "resolveStorageRemotePath").mockResolvedValue({
    remotePath: "/files/source", credentials: { host: "storage.test", port: 22, username: "storage", connectionType: "SSH_KEY" },
  });
  const list = vi.spyOn(ssh, "listRemoteDirectory").mockRejectedValue(new Error("incomplete listing"));
  try {
    mocks.first.mockResolvedValue({ id: "source", storageNodeId: "node", relativePath: "source", name: "source",
      entryType: "DIRECTORY", storageNode: { id: "node", driver: "SFTP", basePath: "/files" } });
    await expect(copy()).rejects.toThrow("incomplete listing");
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ remotePath: "/files/source", requireComplete: true }));
    expect(mocks.upsert).not.toHaveBeenCalled();
  } finally { list.mockRestore(); resolve.mockRestore(); }
});

describe("copyFileEntry with real local files", () => {
  it("refuses to borrow another storage node's move lock", async () => {
    const signal = new AbortController().signal;
    const entry = await mocks.first();
    await expect(copyFileEntry({ session, fileEntryId: entry.id, targetDir: "destination", policy: "overwrite" }, {
      signal,
      target: { entry, sourcePath: entry.relativePath, newRelativePath: "destination/source.txt", caseInsensitive: false },
      lock: { nodeId: "another-node", signal, hasQuotaLock: true, assertHeld: vi.fn(), release: vi.fn() },
    })).rejects.toThrow(apiCopy("apiCopy.files.op.changed"));
    expect(mocks.many).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("rejects a descendant through a case alias on Windows SFTP before listing", async () => {
    mocks.first.mockResolvedValue({
      id: "source", storageNodeId: "node", entryType: "DIRECTORY", name: "Folder", relativePath: "Folder",
      storageNode: { id: "node", driver: "SFTP", basePath: "C:/files" },
    });
    await expect(copyFileEntry({ session, fileEntryId: "source", targetDir: "folder/sub", policy: "overwrite" }))
      .rejects.toThrow(apiCopy("apiCopy.files.op.descendant"));
    expect(mocks.lock).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === "win32").each([Buffer.from("part\\name.txt"), Buffer.from([0xff])])("rejects a member that cannot round-trip through a storage path (%s)", async (name) => {
    await mkdir(path.join(root, "folder"));
    await writeFile(Buffer.concat([Buffer.from(path.join(root, "folder") + "/"), name]), "literal name");
    mocks.first.mockResolvedValue({
      id: "source", storageNodeId: "node", relativePath: "folder", name: "folder", entryType: "DIRECTORY",
      storageNode: { id: "node", driver: "LOCAL", basePath: root },
    });
    await expect(copy()).rejects.toThrow(apiCopy("apiCopy.files.op.invalid"));
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(await readdir(path.join(root, "destination"))).toEqual([]);
  });
  it("revalidates the source after acquiring the operation lock", async () => {
    const source = await mocks.first();
    mocks.first
      .mockResolvedValueOnce(source)
      .mockResolvedValueOnce({ ...source, relativePath: "moved.txt" });
    await expect(copy()).rejects.toThrow("changed");
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(await readdir(path.join(root, "destination"))).toEqual([]);
  });
  it("copies bytes and creates an independent indexed entry", async () => {
    const result = await copy();
    expect(result).toMatchObject({ path: "destination/source.txt", copied: 1 });
    expect(auditUserAction).toHaveBeenCalledExactlyOnceWith("user", "storage.file_copy", {
      sourceNodeId: "node", targetNodeId: "node", sourcePath: "source.txt", targetPath: result.path, status: "completed", count: 1,
    }, "INFO", "team");
    expect(await readFile(path.join(root, result.path), "utf8")).toBe(
      "source bytes",
    );
    expect(await readFile(path.join(root, "source.txt"), "utf8")).toBe(
      "source bytes",
    );
    expect(index.has(result.path)).toBe(true);
    expect(mocks.releaseLock).toHaveBeenCalledOnce();
    expect(mocks.releaseQuota).toHaveBeenCalledOnce();
  });
  it("copies to the top level of the node: the root is the parent of a top-level name", async () => {
    // targetDir "." (or "") is what "copy here" sends for an entry that lives at the root; resolving "." as a
    // relative path failed every such copy before it began.
    const result = await copyFileEntry({ session, fileEntryId: "source", targetDir: ".", policy: "rename" });
    expect(result).toMatchObject({ path: "source (1).txt", copied: 1 });
    expect(await readFile(path.join(root, "source (1).txt"), "utf8")).toBe("source bytes");
    expect(await readFile(path.join(root, "source.txt"), "utf8")).toBe("source bytes");
  });
  it.each(["skip", "rename"] as const)(
    "honors %s for an unindexed physical conflict",
    async (policy) => {
      await writeFile(path.join(root, "destination/source.txt"), "keep me");
      const result = await copy(policy);
      expect(
        await readFile(path.join(root, "destination/source.txt"), "utf8"),
      ).toBe("keep me");
      expect(result.skipped).toBe(policy === "skip");
      if (policy === "rename")
        expect(
          await readFile(path.join(root, "destination/source (1).txt"), "utf8"),
        ).toBe("source bytes");
    },
  );
  it("restores the overwritten file when its metadata commit fails", async () => {
    await writeFile(path.join(root, "destination/source.txt"), "old bytes");
    mocks.upsert.mockRejectedValue(new Error("database offline"));
    await expect(copy("overwrite")).rejects.toThrow("database offline");
    expect(
      await readFile(path.join(root, "destination/source.txt"), "utf8"),
    ).toBe("old bytes");
    expect(await readdir(path.join(root, "destination"))).toEqual([
      "source.txt",
    ]);
  });
  it.each(["job", "lock"])("preserves the destination when the %s is lost during the version snapshot", async lost => {
    const job = new AbortController();
    const lock = new AbortController();
    mocks.access.mockResolvedValue({ allowed: true, signal: lock.signal, assertHeld: () => lock.signal.throwIfAborted() });
    const target = "destination/source.txt";
    await writeFile(path.join(root, target), "old bytes");
    index.set(target, { ...index.get("source.txt")!, id: "target", relativePath: target });
    const failure = new Error("ownership lost");
    mocks.snapshot.mockImplementationOnce(async () => (lost === "job" ? job : lock).abort(failure));
    await expect(copyFileEntry({
      session, fileEntryId: "source", targetDir: "destination", policy: "overwrite", signal: job.signal,
    })).rejects.toBe(failure);
    expect(await readFile(path.join(root, target), "utf8")).toBe("old bytes");
    expect(await readdir(path.join(root, "destination"))).toEqual(["source.txt"]);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.releaseQuota).toHaveBeenCalledOnce();
  });
  it("rolls back a promoted file if the lock is lost during its index transaction", async () => {
    const lock = new AbortController();
    const failure = new Error("lock lost during index update");
    mocks.access.mockResolvedValue({ allowed: true, signal: lock.signal, assertHeld: () => lock.signal.throwIfAborted() });
    await writeFile(path.join(root, "destination/source.txt"), "old bytes");
    mocks.upsert.mockImplementationOnce(async () => lock.abort(failure));
    await expect(copy("overwrite")).rejects.toBe(failure);
    expect(await readFile(path.join(root, "destination/source.txt"), "utf8")).toBe("old bytes");
    expect(await readdir(path.join(root, "destination"))).toEqual(["source.txt"]);
    expect(mocks.releaseQuota).toHaveBeenCalledOnce();
  });
  it("refuses overwrite of recycle-bin files", async () => {
    index.set("destination/source.txt", {
      id: "trash",
      name: "source.txt",
      relativePath: "destination/source.txt",
      entryType: "FILE",
      isDeleted: true,
    });
    await expect(copy("overwrite")).rejects.toThrow("recycle bin");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("preserves a recycled target directory when copying to a new name inside it", async () => {
    index.set("destination", {
      id: "trash", name: "destination", relativePath: "destination", entryType: "DIRECTORY", isDeleted: true,
    });
    await expect(copy()).rejects.toMatchObject({ status: 409 });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(await readdir(path.join(root, "destination"))).toEqual([]);
  });
  it("copies nested files and empty directories, excluding recycled descendants", async () => {
    await mkdir(path.join(root, "folder/empty"), { recursive: true });
    await writeFile(path.join(root, "folder/child.txt"), "child");
    await writeFile(path.join(root, "folder/deleted.txt"), "trash");
    mocks.first.mockResolvedValue({
      id: "source",
      storageNodeId: "node",
      relativePath: "folder",
      name: "folder",
      entryType: "DIRECTORY",
      storageNode: { id: "node", driver: "LOCAL", basePath: root },
    });
    mocks.many.mockResolvedValue([{ relativePath: "folder/deleted.txt" }]);
    const result = await copy();
    expect(result.copied).toBe(3);
    expect(await readdir(path.join(root, "destination/folder"))).toEqual([
      "child.txt",
      "empty",
    ]);
    expect(
      await readFile(path.join(root, "destination/folder/child.txt"), "utf8"),
    ).toBe("child");
  });
  it("checks the access to where the copy goes before creating anything there", async () => {
    await mkdir(path.join(root, "folder"));
    await writeFile(path.join(root, "folder/private.txt"), "private");
    mocks.first.mockResolvedValue({
      id: "source",
      storageNodeId: "node",
      relativePath: "folder",
      name: "folder",
      entryType: "DIRECTORY",
      storageNode: { id: "node", driver: "LOCAL", basePath: root },
    });
    // Writing the copy's root covers what goes below it: the root is what is checked.
    mocks.capabilities.mockImplementation(
      async ({ targets }: { targets: Array<{ storageNodeId: string; relativePath?: string | null }> }) =>
        new Map(
          targets.map((target) => [
            `${target.storageNodeId}:${target.relativePath ?? ""}`,
            target.relativePath === "destination/folder"
              ? { canRead: false, canWrite: false, canDelete: false }
              : { canRead: true, canWrite: true, canDelete: true },
          ]),
        ),
    );
    await expect(copy()).rejects.toThrow("没有此存储节点或路径的访问授权");
    expect(await readdir(path.join(root, "destination"))).toEqual([]);
  });
  it("refuses symbolic links during recursive copy", async () => {
    await mkdir(path.join(root, "folder"));
    await symlink(
      path.join(root, process.platform === "win32" ? "destination" : "source.txt"),
      path.join(root, "folder/link"),
      process.platform === "win32" ? "junction" : "file",
    );
    mocks.first.mockResolvedValue({
      id: "source",
      storageNodeId: "node",
      relativePath: "folder",
      name: "folder",
      entryType: "DIRECTORY",
      storageNode: { id: "node", driver: "LOCAL", basePath: root },
    });
    await expect(copy()).rejects.toThrow("special file");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
  it("blocks nested destinations and honors cancellation before writes", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      copyFileEntry({
        session,
        fileEntryId: "source",
        targetDir: "destination",
        policy: "rename",
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(copyCandidateName("archive.tar.gz", 2, false)).toBe(
      "archive.tar (2).gz",
    );
    expect(copyCandidateName("folder.name", 2, true)).toBe("folder.name (2)");
  });
});

// Regression: preserve the filesystem/index invariant on failed directory copy.
it("directory metadata failure must roll back created root or be unconfirmed", async () => {
  await mkdir(path.join(root, "folder"));
  mocks.first.mockResolvedValue({ id: "source", storageNodeId: "node", relativePath: "folder", name: "folder", entryType: "DIRECTORY", storageNode: { id: "node", driver: "LOCAL", basePath: root } });
  mocks.upsert.mockRejectedValueOnce(new Error("database offline"));
  let failure: unknown;
  try { await copy(); } catch (error) { failure = error; }
  const remaining = await readdir(path.join(root, "destination"));
  expect(remaining.length === 0 || failure instanceof FileOperationUncertainError).toBe(true);
});

it.each(["contents", "index"])("preserves a newly created directory when %s prevents safe compensation", async (conflict) => {
  await mkdir(path.join(root, "folder"));
  mocks.first.mockResolvedValue({ id: "source", storageNodeId: "node", relativePath: "folder", name: "folder", entryType: "DIRECTORY", storageNode: { id: "node", driver: "LOCAL", basePath: root } });
  mocks.upsert.mockImplementationOnce(async () => {
    if (conflict === "contents") await writeFile(path.join(root, "destination/folder/new.txt"), "preserve");
    else index.set("destination/folder", {id:"committed", relativePath:"destination/folder",name:"folder",entryType:"DIRECTORY",isDeleted:false});
    throw new Error("database response lost");
  });
  await expect(copy()).rejects.toBeInstanceOf(FileOperationUncertainError);
  expect(await readdir(path.join(root, "destination"))).toContain("folder");
  if (conflict === "contents") expect(await readFile(path.join(root, "destination/folder/new.txt"), "utf8")).toBe("preserve");
});
