import { serverRequest, routes } from "./server-route-request";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  createServerProfileMock,
  deleteServerProfileMock,
  getServerDeletionImpactMock,
  describeServerStorageFatesMock,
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
  describeServerStorageFatesMock: vi.fn(),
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

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async (permission: string) => {
    const session = await requirePermissionMock(permission);
    return session instanceof Response ? session : { session };
  },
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
  describeServerStorageFates: describeServerStorageFatesMock,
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

describe("server routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A customer is active: in the all-customers view a create names its customer in the form (see create-customer-choice-and-batch-limits.test.ts).
    requirePermissionMock.mockResolvedValue({ userId: "user_1", roles: ["admin"], currentTeamId: "team_1", username: "admin", mustChangePassword: false });
    prismaServerFindFirstMock.mockResolvedValue({ name: "prod" });
    prismaStorageNodeCountMock.mockResolvedValue(0);
    getServerDeletionImpactMock.mockResolvedValue({ storageNodes: 0 });
    describeServerStorageFatesMock.mockResolvedValue([]);
    getBlockingServerDeletionImpactMock.mockReturnValue([]);
  });

  it.each(Object.keys(routes) as (keyof typeof routes)[])("%s checks server:write before doing any work", async operation => {
    requirePermissionMock.mockResolvedValueOnce(Response.json({ error: "denied" }, { status: 403 }));
    expect((await serverRequest(operation, new FormData())).status).toBe(403);
    expect(requirePermissionMock).toHaveBeenCalledWith("server:write");
    for (const op of [createServerProfileMock, updateServerProfileMock, deleteServerProfileMock, prismaServerFindFirstMock, prismaServerUpdateManyMock, revalidatePathMock]) {
      expect(op).not.toHaveBeenCalled();
    }
  });

  it("does not disclose unexpected authentication errors", async () => {
    requirePermissionMock.mockRejectedValueOnce(new Error("database unavailable"));
    const result = await serverRequest("create", new FormData());
    expect(result.status).toBe(500);
    expect(result.error).not.toContain("database unavailable");
  });

  it("returns a success message with onboarding warnings when direct setup needs retry", async () => {
    createServerProfileMock.mockResolvedValueOnce({
      onboardingWarnings: [
        "目标服务器直连自动配置失败：connect ETIMEDOUT。VPS 节点和存储节点已创建，可稍后在 VPS 管理面板重试启用直连。",
      ],
    });
    const formData = new FormData();
    formData.set("name", "direct-node");
    formData.set("host", "203.0.113.10");
    formData.set("port", "22");
    formData.set("username", "root");
    formData.set("connectionType", "SSH_KEY");
    formData.set("sshKeyId", "key_1");
    formData.set("enableDirectGateway", "on");
    formData.set("storagePath", "/data/vch-files");

    const result = await serverRequest("create", formData);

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

  it("reports an unverified Windows login and switches only the Windows management mode", async () => {
    const profile = { id: "srv_1", operatingSystem: "WINDOWS", enabled: true, managementMode: "DIRECT", onboardingWarnings: [] };
    createServerProfileMock.mockResolvedValueOnce(profile);
    const fields = new FormData();
    fields.set("name", "windows");
    fields.set("host", "203.0.113.21");
    fields.set("operatingSystem", "WINDOWS");
    const result = await serverRequest("create", fields);
    expect(result).toMatchObject({ serverId: "srv_1", directRdp: true, commandReady: false });
    expect(result.success).toContain("未验证 RDP 端口或登录");
    updateServerProfileMock.mockResolvedValueOnce({ ...profile, managementMode: "AGENT" });
    const switchMode = new FormData();
    switchMode.set("operation", "switch-to-agent");
    expect((await serverRequest("update", switchMode)).status).toBe(200);
    expect(updateServerProfileMock).toHaveBeenCalledWith("srv_1", { operatingSystem: "WINDOWS", managementMode: "AGENT" }, expect.anything());
  });

  it("leaves a blank storage path to the server, which picks the login user's folder", async () => {
    createServerProfileMock.mockResolvedValueOnce({ onboardingWarnings: [] });
    const formData = new FormData();
    formData.set("name", "ubuntu-node");
    formData.set("host", "203.0.113.20");
    formData.set("port", "22");
    formData.set("username", "ubuntu");
    formData.set("connectionType", "SSH_KEY");
    formData.set("sshKeyId", "key_1");
    formData.set("storagePath", "  ");

    const result = await serverRequest("create", formData);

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
    const formData = new FormData();
    formData.set("name", "pending-node");
    formData.set("host", "203.0.113.104");
    formData.set("port", "22");
    formData.set("username", "root");
    formData.set("connectionType", "PASSWORD");
    formData.set("password", "secret123");
    formData.set("saveAsDraftOnConnectionFailure", "on");

    const result = await serverRequest("create", formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toContain("节点配置已保存为停用状态");
    expect(result.success).toContain("connect ECONNREFUSED 203.0.113.104:22");
    expect(createServerProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ saveAsDraftOnConnectionFailure: true }),
      expect.objectContaining({ userId: "user_1" }),
    );
  });

  it("rejects batch enable so SSH trust checks cannot be bypassed", async () => {
    const formData = new FormData();
    formData.set("enabled", "true");
    formData.append("serverIds", "srv_1");

    const result = await serverRequest("batch-disable", formData);

    expect(result.success).toBeUndefined();
    expect(result.error).toContain("必须逐台完成首次启用");
    expect(prismaServerUpdateManyMock).not.toHaveBeenCalled();
  });

  it("updates an existing server from edit form data", async () => {
    updateServerProfileMock.mockResolvedValueOnce({
      id: "srv_1",
      name: "hk-node-01",
    });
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

    const result = await serverRequest("update", formData);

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
    const form = (fields: Record<string, string>) => {
      const formData = new FormData();
      for (const [key, value] of Object.entries({ name: "node", host: "203.0.113.30", port: "22", username: "root", connectionType: "SSH_KEY", sshKeyId: "key_1", ...fields })) formData.set(key, value);
      return formData;
    };

    await serverRequest("create", form({ syncTargetAuth: "one-time-key" }));
    expect(createServerProfileMock).toHaveBeenLastCalledWith(expect.objectContaining({ syncTargetAuth: "one-time-key" }), expect.anything());

    await serverRequest("update", form({ serverId: "srv_1", syncTargetAuth: "credential" }));
    expect(updateServerProfileMock).toHaveBeenLastCalledWith("srv_1", expect.objectContaining({ syncTargetAuth: "credential" }), expect.anything());

    // A missing or unknown value never changes what the server has.
    await serverRequest("update", form({ serverId: "srv_1", syncTargetAuth: "always" }));
    expect(updateServerProfileMock.mock.calls.at(-1)![1]).not.toHaveProperty("syncTargetAuth");
    await serverRequest("create", form({}));
    expect(createServerProfileMock.mock.calls.at(-1)![0]).not.toHaveProperty("syncTargetAuth");
  });

  it("[r3] names each storage node that goes through the VPS, and what deleting it does to it, before asking for the name", async () => {
    describeServerStorageFatesMock.mockResolvedValueOnce([{ name: "prod 的存储", fate: "deleted" }, { name: "prod drive", fate: "kept" }]);
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    const result = await serverRequest("delete", formData);
    expect(result).toMatchObject({ relatedStorage: [{ name: "prod 的存储", fate: "deleted" }, { name: "prod drive", fate: "kept" }] });
    expect(describeServerStorageFatesMock).toHaveBeenCalledWith("srv_1");
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
  });

  it("refuses to delete a VPS until the current node name is typed", async () => {
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    formData.set("confirmDelete", "true");
    formData.set("confirmName", "wrong-name");

    const result = await serverRequest("delete", formData);

    expect(result).toMatchObject({
      details: { relatedStorageCount: 0 },
      error: "请输入 VPS 名称“prod”以确认删除。",
    });
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
  });

  it("accepts the copied name with consecutive spaces and rejects a different single-space name", async () => {
    prismaServerFindFirstMock.mockResolvedValue({ name: "prod  west" });
    deleteServerProfileMock.mockResolvedValueOnce({ deleted: true });
    const data = new FormData();
    data.set("serverId", "srv_1");
    data.set("confirmDelete", "true");
    data.set("confirmName", "prod west");
    expect((await serverRequest("delete", data)).error).toBeTruthy();
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
    data.set("confirmName", "prod  west");
    expect((await serverRequest("delete", data)).success).toBeTruthy();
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
    const formData = new FormData();
    formData.set("serverId", "srv_1");

    const result = await serverRequest("delete", formData);

    // In words: the sentence listed the fields of the count ("files=4, scheduledTasks=1").
    expect(result.error).toBe("该 VPS 仍被业务数据引用，暂不能删除：文件 4 个、定时任务 1 个。请先迁移或移除这些内容。");
    expect(deleteServerProfileMock).not.toHaveBeenCalled();
  });

  it("deletes a VPS only after typed-name confirmation matches the current node", async () => {
    deleteServerProfileMock.mockResolvedValueOnce({ deleted: true });
    const formData = new FormData();
    formData.set("serverId", "srv_1");
    formData.set("confirmDelete", "true");
    formData.set("confirmName", "prod");

    const result = await serverRequest("delete", formData);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe("节点已删除。");
    expect(deleteServerProfileMock).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "user_1" }));
    expect(revalidatePathMock).toHaveBeenCalledWith("/servers");
    expect(revalidatePathMock).toHaveBeenCalledWith("/storage");
  });
});
