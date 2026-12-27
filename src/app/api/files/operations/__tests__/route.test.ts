import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  active: vi.fn(),
  requestCancel: vi.fn(),
  count: vi.fn(),
  unique: vi.fn(),
  entries: vi.fn(),
  grants: vi.fn(),
  transaction: vi.fn(),
  options: vi.fn(),
  body: {} as Record<string, unknown>,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    job: { findMany: mocks.list, findUnique: mocks.unique, findFirst: mocks.active, updateMany: mocks.requestCancel, count: mocks.count },
    fileEntry: { findMany: mocks.entries },
    storageNode: { findMany: async () => [{ id: "node" }, { id: "another" }] },
    userStorageAccess: { findMany: mocks.grants },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: (
    _request: Request,
    options: unknown,
    handler: (context: unknown) => unknown,
  ) => {
    mocks.options(options);
    return handler({
      session: { userId: "user", currentTeamId: "team" },
      body: mocks.body,
    });
  },
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: () => "en" }));
vi.mock("@/lib/auth/team-scope", () => ({
  liveCustomerRowsWhere: () => ({}),
  activeCustomerTeamWhere: () => ({ teamId: "team" }),
  isGlobalTeamManager: () => false,
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: (_session: unknown, permission: string) => permission !== "storage:manage-node",
}));
import { GET, PATCH, POST } from "../route";

const payload = {
  requestId: "89d25d27-5d36-4f9d-9350-c43fdd125114",
  action: "copy",
  fileEntryIds: ["ok", "uncertain", "failed", "pending"],
  targetDir: "target",
  policy: "rename",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.grants.mockResolvedValue([]);
});
describe("file operation task listing", () => {
  it("does not acknowledge cancellation after the job has already settled", async () => {
    mocks.body = { id: payload.requestId };
    mocks.active.mockResolvedValue({ id: payload.requestId, payload });
    mocks.requestCancel.mockResolvedValue({ count: 0 });
    mocks.count.mockResolvedValue(1);
    // Ended a moment before the press: nothing was stopped, and it is no error either.
    const late = await PATCH(new Request("http://local/api/files/operations", { method: "PATCH" }));
    expect(await late.json()).toEqual({ requested: false });
    mocks.count.mockResolvedValue(0);
    await expect(PATCH(new Request("http://local/api/files/operations", { method: "PATCH" }))).rejects.toMatchObject({ status: 404 });
    expect(mocks.requestCancel).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: payload.requestId, createdBy: "user", teamId: "team" }),
      data: { payload: { ...payload, cancelRequested: true } },
    }));
  });

  it.each([
    ["C:/data", ["root", "other"]],
    ["/data", ["root", "child", "other"]],
  ] as const)("queues a selected subtree only once according to the path rules at %s", async (basePath, expected) => {
    const storageNode = { driver: "SFTP", basePath, server: null };
    mocks.body = { ...payload, action: "move", fileEntryIds: ["root", "child", "other"] };
    mocks.unique.mockResolvedValue(null);
    mocks.entries.mockResolvedValue([
      { id: "root", storageNodeId: "node", storageNode, relativePath: "Photos", entryType: "DIRECTORY" },
      { id: "child", storageNodeId: "node", storageNode, relativePath: "photos/item.jpg", entryType: "FILE" },
      { id: "other", storageNodeId: "another", storageNode, relativePath: "Photos/item.jpg", entryType: "FILE" },
    ]);
    const create = vi.fn().mockResolvedValue({ id: payload.requestId });
    mocks.transaction.mockImplementation(run => run({
      $executeRaw: vi.fn(), job: { findUnique: mocks.unique, count: vi.fn().mockResolvedValue(0), create },
    }));
    await POST(new Request("http://local/api/files/operations", { method: "POST" }));
    expect(create.mock.calls[0]![0].data.payload).toMatchObject({
      fileEntryIds: expected, requestedFileEntryIds: ["root", "child", "other"],
    });
  });

  it.each([
    ["copy", "canRead"], ["move", "canRead"], ["move", "canWrite"], ["delete", "canDelete"],
  ])(
    "checks source path permissions before persisting a %s task without %s",
    async (action, permission) => {
      mocks.body = { ...payload, action, fileEntryIds: ["private"] };
      mocks.unique.mockResolvedValue(null);
      mocks.entries.mockResolvedValue([
        {
          id: "private",
          storageNodeId: "node",
          relativePath: "restricted/private.txt",
          entryType: "FILE",
        },
      ]);
      mocks.grants.mockResolvedValue([{
        storageNodeId: "node", pathPrefix: "restricted", canRead: true, canWrite: true, canDelete: true,
        [permission]: false,
      }]);
      await expect(
        POST(
          new Request("http://local/api/files/operations", { method: "POST" }),
        ),
      ).rejects.toMatchObject({ status: 403 });
      expect(mocks.grants).toHaveBeenCalledOnce();
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );
  it("does not enqueue a job when the source grants could not be loaded", async () => {
    mocks.body = { ...payload, fileEntryIds: ["private"] };
    mocks.unique.mockResolvedValue(null);
    mocks.entries.mockResolvedValue([{ id: "private", storageNodeId: "node", relativePath: "private.txt" }]);
    const failure = new Error("grant lookup failed");
    mocks.grants.mockRejectedValue(failure);
    await expect(POST(new Request("http://local/api/files/operations", { method: "POST" }))).rejects.toBe(failure);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("names the file operation when a request fails for a reason of its own", async () => {
    // The fallback message of all three handlers was the preferences route's: "Failed to save preferences".
    mocks.list.mockResolvedValue([]);
    await GET(new Request("http://local/api/files/operations"));
    expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: "File operation failed" }));
  });
  it("deduplicates a job that finishes between the two reads", async () => {
    mocks.list
      .mockResolvedValueOnce([{ id: "changing", status: "RUNNING", payload }])
      .mockResolvedValueOnce([
        { id: "changing", status: "COMPLETED", payload },
      ]);
    const result = await (
      await GET(new Request("http://local/api/files/operations"))
    ).json();
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0].status).toBe("COMPLETED");
    expect(result.jobs[0]).toMatchObject({ action: "copy", count: 4 });
  });
  it("retains old active jobs when many newer jobs have completed", async () => {
    mocks.list
      .mockResolvedValueOnce([
        { id: "old-running", status: "RUNNING", payload },
      ])
      .mockResolvedValueOnce(
        Array.from({ length: 30 }, (_, index) => ({
          id: `new-${index}`,
          status: "COMPLETED",
          payload,
        })),
      );
    const response = await GET(
      new Request("http://local/api/files/operations"),
    );
    const result = await response.json();
    expect(result.jobs).toHaveLength(31);
    expect(result.jobs[0]).toMatchObject({ id: "old-running", retry: null });
    expect(mocks.list).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          type: "storage.file-operation",
          createdBy: "user",
          teamId: "team",
          status: { in: ["PENDING", "RUNNING"] },
        },
        take: 20,
      }),
    );
    expect(mocks.list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          type: "storage.file-operation",
          createdBy: "user",
          teamId: "team",
          status: { notIn: ["PENDING", "RUNNING"] },
        },
        take: 30,
      }),
    );
  });
  it("only offers retry for confirmed failures and roots that never started", async () => {
    mocks.list.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: "failed-job",
        status: "FAILED",
        payload,
        result: {
          items: [
            { id: "ok", state: "success" },
            { id: "uncertain", state: "running" },
            { id: "failed", state: "error" },
          ],
        },
      },
    ]);
    const result = await (
      await GET(new Request("http://local/api/files/operations"))
    ).json();
    expect(result.jobs[0].retry.fileEntryIds).toEqual(["failed", "pending"]);
  });
});
