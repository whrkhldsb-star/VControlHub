import { expect, it, vi } from "vitest";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { syncSftpDirectoryEntries } from "../sftp-sync";

const { unlock, list, index, files } = vi.hoisted(() => ({
  unlock: vi.fn(), list: vi.fn(), index: vi.fn(),
  files: { findMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
}));

vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => unlock }));
vi.mock("@/lib/ssh/sftp-credentials", () => ({ resolveStorageSshCredentials: () => ({}) }));
vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: async ({ remotePath }: { remotePath: string }) => remotePath,
  listRemoteDirectory: list,
}));
vi.mock("@/lib/db", () => ({ prisma: { fileEntry: files, $queryRaw: index } }));

const node = { id: "n", name: "node", driver: "SFTP", basePath: "/data", teamId: null,
  host: null, port: null, username: null, hostKeySha256: null, server: null } as const;

it.each([
  ["listing", 0], ["index lookup", 0], ["write batch", 1], ["prune", 2], ["unlock", 2],
] as const)("stops sync on lease loss during %s", async (stage, writes) => {
  vi.clearAllMocks();
  const controller = new AbortController();
  const lost = new LeaseLostError("job");
  const cancelAt = (point: string) => {
    if (stage === point) controller.abort(lost);
  };
  list.mockImplementation(async ({ signal }) => {
    cancelAt("listing");
    if (signal.aborted) throw new Error("channel closed");
    return Array.from({ length: 501 }, (_, i) => ({ name: String(i), type: "directory" }));
  });
  files.findMany.mockImplementation(async () => { cancelAt("index lookup"); return []; });
  files.createMany.mockImplementation(async ({ data }) => { cancelAt("write batch"); return { count: data.length }; });
  index.mockImplementation(async () => {
    cancelAt("prune");
    return stage === "prune" ? [{ id: "d", relativePath: "stale", updatedAt: new Date(0), entryType: "FILE" }] : [];
  });
  unlock.mockImplementation(async () => cancelAt("unlock"));
  await expect(syncSftpDirectoryEntries({ node, recursive: true, directoryTimeoutMs: 60_000, signal: controller.signal }))
    .rejects.toBe(lost);
  expect(list).toHaveBeenCalledTimes(1);
  expect(unlock).toHaveBeenCalledTimes(1);
  expect(files.createMany).toHaveBeenCalledTimes(writes);
  expect(files.deleteMany).not.toHaveBeenCalled();
  expect(files.updateMany).not.toHaveBeenCalled();
});
