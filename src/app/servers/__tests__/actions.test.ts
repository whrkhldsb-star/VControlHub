import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/errors";

const {
  createServerProfileMock,
  deleteServerProfileMock,
  getServerDeletionImpactMock,
  getBlockingServerDeletionImpactMock,
  prismaServerFindFirstMock,
  prismaStorageNodeCountMock,
  updateServerProfileMock,
  toggleServerEnabledMock,
  requirePermissionMock,
  revalidatePathMock,
  prismaServerUpdateManyMock,
  sessionHasPermissionMock,
  teamWhereMock,
  serverTeamWhereMock,
} = vi.hoisted(() => ({
  createServerProfileMock: vi.fn(),
  deleteServerProfileMock: vi.fn(),
  getServerDeletionImpactMock: vi.fn(),
  getBlockingServerDeletionImpactMock: vi.fn(),
  prismaServerFindFirstMock: vi.fn(),
  prismaStorageNodeCountMock: vi.fn(),
  updateServerProfileMock: vi.fn(),
  toggleServerEnabledMock: vi.fn(),
  requirePermissionMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  prismaServerUpdateManyMock: vi.fn(),
  sessionHasPermissionMock: vi.fn(() => true),
  teamWhereMock: vi.fn(() => ({})),
  serverTeamWhereMock: vi.fn((_session?: unknown, _capability?: string) => ({})),
}));

vi.mock("next/cache", () => ({
  revalidatePath: revalidatePathMock,
}));

vi.mock("@/lib/auth/authorization", () => ({
  requirePermission: requirePermissionMock,
  sessionHasPermission: sessionHasPermissionMock,
}));

vi.mock("@/lib/auth/team-scope", () => ({
  teamWhere: teamWhereMock,
  serverTeamWhere: serverTeamWhereMock,
  serverProfileTeamWhere: (session: unknown) => serverTeamWhereMock(session, "manage"),
  isGlobalTeamManager: vi.fn(() => true),
  teamCreateData: vi.fn(() => ({})),
  teamAccessFilter: vi.fn(() => undefined),
}));

vi.mock("@/lib/server/service", () => ({
  createServerProfile: createServerProfileMock,
  createSshKey: vi.fn(),
  deleteServerProfile: deleteServerProfileMock,
  getServerDeletionImpact: getServerDeletionImpactMock,
  getBlockingServerDeletionImpact: getBlockingServerDeletionImpactMock,
  setServerDirectGatewayEnabled: vi.fn(),
  toggleServerEnabled: toggleServerEnabledMock,
  updateServerProfile: updateServerProfileMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: {
      findFirst: prismaServerFindFirstMock,
      findUnique: prismaServerFindFirstMock,
      updateMany: prismaServerUpdateManyMock,
    },
    storageNode: { count: prismaStorageNodeCountMock },
  },
}));

describe("server actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A customer is active: in the all-customers view a create names its customer in the form (see create-customer-choice-and-batch-limits.test.ts).
    requirePermissionMock.mockResolvedValue({ userId: "user_1", roles: ["admin"], currentTeamId: "team_1", username: "admin", mustChangePassword: false });
    prismaServerFindFirstMock.mockResolvedValue({ name: "prod" });
    prismaStorageNodeCountMock.mockResolvedValue(0);
    getServerDeletionImpactMock.mockResolvedValue({ storageNodes: 0 });
    getBlockingServerDeletionImpactMock.mockReturnValue([]);
  });

  it.each(["createServerAction", "updateServerAction", "createSshKeyAction", "toggleServerAction", "reverifyServerHostKeyAction",
    "toggleDirectGatewayAction", "batchToggleServerAction", "deleteServerAction", "reinstallServerAgentAction", "getWindowsAgentInstallCommandAction"] as const)(
    "%s returns the localized permission denial inline before doing any work", async name => {
      requirePermissionMock.mockRejectedValueOnce(new ForbiddenError("缺少权限：server:write"));
      expect(await (await import("../actions"))[name](null, new FormData())).toEqual({ error: "缺少权限：server:write" });
      for (const op of [createServerProfileMock, updateServerProfileMock, deleteServerProfileMock, prismaServerFindFirstMock, prismaServerUpdateManyMock, revalidatePathMock]) expect(op).not.toHaveBeenCalled();
    });
  it.each([Object.assign(new Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" }), new Error("database unavailable")])(
    "preserves redirects and unexpected permission-check failures", async error => {
      requirePermissionMock.mockRejectedValueOnce(error);
      await expect((await import("../actions")).createServerAction(null, new FormData())).rejects.toBe(error);
    });

  it("returns a success message with onboarding warnings when direct setup needs retry", async () => {
    createServerProfileMock.mockResolvedValueOnce({
      onboardingWarnings: [
        "目标服务器直连自动配置失败：connect ETIMEDOUT。VPS 节点和存储节点已创建，可稍后在 VPS 管理面板重试启用直连。",
      ],
    });
    const { createServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("name", "direct-node");
    formData.set("host", "203.0.113.10");
    formData.set("port", "22");
    formData.set("username", "root");
    formData.set("connectionType", "SSH_KEY");
    formData.set("sshKeyId", "key_1");
    formData.set("enableDirectGateway", "on");
    formData.set("storagePath", "/data/vch-files");

    const result = await createServerAction(null, formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toContain("VPS 节点已纳管");
    expect(result.success).toContain("自动配置项需要处理");
    expect(result.success).toContain("connect ETIMEDOUT");
    expect(createServerProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        enableDirectGateway: true,
        saveAsDraftOnConnectionFailure: false,
        storagePath: "/data/vch-files",
      }),
      expect.objectContaining({ userId: "user_1" }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/servers");
  });

  it("leaves a blank storage path to the server, which picks the login user's folder", async () => {
    createServerProfileMock.mockResolvedValueOnce({ onboardingWarnings: [] });
    const { createServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("name", "ubuntu-node");
    formData.set("host", "203.0.113.20");
    formData.set("port", "22");
    formData.set("username", "ubuntu");
    formData.set("connectionType", "SSH_KEY");
    formData.set("sshKeyId", "key_1");
    formData.set("storagePath", "  ");

    const result = await createServerAction(null, formData);

    expect(result.error).toBeUndefined();
    expect(createServerProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ username: "ubuntu", storagePath: undefined }),
      expect.objectContaining({ userId: "user_1" }),
    );
  });

  it("reports a saved disabled draft when SSH is not ready", async () => {
    createServerProfileMock.mockResolvedValueOnce({
      id: "srv_draft",
      enabled: false,
      draftReason: "connect ECONNREFUSED 203.0.113.104:22",
      onboardingWarnings: [],
    });
    const { createServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("name", "pending-node");
    formData.set("host", "203.0.113.104");
    formData.set("port", "22");
    formData.set("username", "root");
    formData.set("connectionType", "PASSWORD");
    formData.set("password", "secret123");
    formData.set("saveAsDraftOnConnectionFailure", "on");

    const result = await createServerAction(null, formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toContain("节点配置已保存为停用状态");
    expect(result.success).toContain("connect ECONNREFUSED 203.0.113.104:22");
    expect(createServerProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ saveAsDraftOnConnectionFailure: true }),
      expect.objectContaining({ userId: "user_1" }),
    );
  });

  it("rejects batch enable so SSH trust checks cannot be bypassed", async () => {
    const { batchToggleServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("enabled", "true");
    formData.append("serverIds", "srv_1");

    const result = await batchToggleServerAction(null, formData);

    expect(result.success).toBeUndefined();
    expect(result.error).toContain("必须逐台完成首次启用");
    expect(prismaServerUpdateManyMock).not.toHaveBeenCalled();
  });

  it("updates an existing server from edit form data", async () => {
    updateServerProfileMock.mockResolvedValueOnce({
      id: "srv_1",
      name: "hk-node-01",
    });
    const { updateServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    formData.set("name", "hk-node-01");
    formData.set("host", "198.51.100.45");
    formData.set("port", "22");
    formData.set("username", "root");
    formData.set("connectionType", "PASSWORD");
    formData.set("password", "new-secret");
    formData.set("description", "updated");
    formData.set("tags", "prod,cy");

    const result = await updateServerAction(null, formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe("VPS 节点已更新并通过连接校验。");
    expect(updateServerProfileMock).toHaveBeenCalledWith(
      "srv_1",
      expect.objectContaining({
        host: "198.51.100.45",
        port: 22,
        username: "root",
        connectionType: "PASSWORD",
        password: "new-secret",
        tags: ["prod", "cy"],
      }),
      expect.objectContaining({ userId: "user_1" }),
    );
    expect(revalidatePathMock).toHaveBeenCalledWith("/servers");
  });

  it("passes the sync login choice through on create and edit, and leaves it alone when the form has none", async () => {
    createServerProfileMock.mockResolvedValue({ onboardingWarnings: [] });
    updateServerProfileMock.mockResolvedValue({ id: "srv_1" });
    const { createServerAction, updateServerAction } = await import("../actions");
    const form = (fields: Record<string, string>) => {
      const formData = new FormData();
      for (const [key, value] of Object.entries({ name: "node", host: "203.0.113.30", port: "22", username: "root", connectionType: "SSH_KEY", sshKeyId: "key_1", ...fields })) formData.set(key, value);
      return formData;
    };

    await createServerAction(null, form({ syncTargetAuth: "one-time-key" }));
    expect(createServerProfileMock).toHaveBeenLastCalledWith(expect.objectContaining({ syncTargetAuth: "one-time-key" }), expect.anything());

    await updateServerAction(null, form({ serverId: "srv_1", syncTargetAuth: "credential" }));
    expect(updateServerProfileMock).toHaveBeenLastCalledWith("srv_1", expect.objectContaining({ syncTargetAuth: "credential" }), expect.anything());

    // A missing or unknown value never changes what the server has.
    await updateServerAction(null, form({ serverId: "srv_1", syncTargetAuth: "always" }));
    expect(updateServerProfileMock.mock.calls.at(-1)![1]).not.toHaveProperty("syncTargetAuth");
    await createServerAction(null, form({}));
    expect(createServerProfileMock.mock.calls.at(-1)![0]).not.toHaveProperty("syncTargetAuth");
  });

  it("refuses to delete a VPS until the current node name is typed", async () => {
    const { deleteServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    formData.set("confirmDelete", "true");
    formData.set("confirmName", "wrong-name");

    const result = await deleteServerAction(null, formData);

    expect(result).toEqual({
      relatedStorageCount: 0,
      error: "请输入 VPS 名称“prod”以确认删除。",
    });
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
  });

  it("accepts the copied name with consecutive spaces and rejects a different single-space name", async () => {
    const { deleteServerAction } = await import("../actions");
    prismaServerFindFirstMock.mockResolvedValue({ name: "prod  west" });
    deleteServerProfileMock.mockResolvedValueOnce({ deleted: true });
    const data = new FormData();
    data.set("serverId", "srv_1");
    data.set("confirmDelete", "true");
    data.set("confirmName", "prod west");
    expect((await deleteServerAction(null, data)).error).toBeTruthy();
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
    data.set("confirmName", "prod  west");
    expect((await deleteServerAction(null, data)).success).toBeTruthy();
  });

  it("blocks the delete confirmation when managed resources still reference the VPS", async () => {
    getServerDeletionImpactMock.mockResolvedValueOnce({
      storageNodes: 1,
      files: 4,
      scheduledTasks: 1,
    });
    getBlockingServerDeletionImpactMock.mockReturnValueOnce([
      ["files", 4],
      ["scheduledTasks", 1],
    ]);
    const { deleteServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("serverId", "srv_1");

    const result = await deleteServerAction(null, formData);

    // In words: the sentence listed the fields of the count ("files=4, scheduledTasks=1").
    expect(result.error).toBe("该 VPS 仍被业务数据引用，暂不能删除：文件 4 个、定时任务 1 个。请先迁移或移除这些内容。");
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
  });

  it("deletes a VPS only after typed-name confirmation matches the current node", async () => {
    deleteServerProfileMock.mockResolvedValueOnce({ deleted: true });
    const { deleteServerAction } = await import("../actions");
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    formData.set("confirmDelete", "true");
    formData.set("confirmName", "prod");

    const result = await deleteServerAction(null, formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe("节点已删除。");
    expect(deleteServerProfileMock).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "user_1" }));
    expect(revalidatePathMock).toHaveBeenCalledWith("/servers");
    expect(revalidatePathMock).toHaveBeenCalledWith("/storage");
  });
});
