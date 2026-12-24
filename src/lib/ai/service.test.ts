import { describe, expect, it, vi, beforeEach } from "vitest";

const prismaMockRef = vi.hoisted(() => ({ current: null as unknown }));

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
  // Array form returns the operations; callback form runs against the mock.
  $transaction: vi.fn(async (arg: unknown): Promise<unknown> =>
    typeof arg === "function" ? (arg as (tx: unknown) => Promise<unknown>)(prismaMockRef.current) : arg),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(),
    setting: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
    approvalPolicyOverride: { findMany: vi.fn(async () => []) },
    aiProvider: {
      findMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    aiConversation: {
      findMany: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    aiMessage: {
      deleteMany: vi.fn(),
    },
    aiHostedAction: {
      deleteMany: vi.fn(),
    },
  },
}));

prismaMockRef.current = prismaMock;
vi.mock("@/lib/db", () => ({ prisma: prismaMock, isUniqueViolation: (error: unknown) => (error as { code?: string })?.code === "P2002" }));
vi.mock("@/lib/crypto/service", () => ({
  encrypt: (value: string) => `encrypted:${value}`,
  decrypt: (value: string) => value.replace(/^encrypted:/, ""),
  isEncrypted: (value: string) => value.startsWith("encrypted:"),
}));
vi.mock("@/lib/settings/runtime", async (original) => ({
  ...await original<typeof import("@/lib/settings/runtime")>(),
  getAiProviderListLimit: vi.fn(async () => 42),
  getAiConversationListLimit: vi.fn(async () => 123),
}));

const { listProviders, listConversations, createProvider, updateProvider, createConversation, updateConversation, deleteConversation } = await import("./service");

const session = { userId: "u1", roles: ["operator" as const], currentTeamId: "team-a" };

describe("AI service list hydration limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.aiProvider.findMany.mockResolvedValue([]);
    prismaMock.aiProvider.create.mockResolvedValue({ id: "p1" });
    prismaMock.aiProvider.findFirst.mockResolvedValue({ id: "p1" });
    prismaMock.aiProvider.findUnique.mockResolvedValue({ id: "p1" });
    prismaMock.aiProvider.update.mockResolvedValue({ id: "p1" });
    prismaMock.aiProvider.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiConversation.findMany.mockResolvedValue([]);
    prismaMock.aiConversation.create.mockResolvedValue({
      id: "c1",
      providerId: "p1",
      createdBy: "u1",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      provider: { id: "p1", name: "p", type: "OPENAI_COMPATIBLE" },
    });
  });

  it("uses the runtime-tunable AI provider list limit", async () => {
    await listProviders("u1");

    expect(prismaMock.aiProvider.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { createdBy: "u1" },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      take: 42,
    }));
  });

  it("uses the runtime-tunable AI conversation list limit", async () => {
    await listConversations(session);

    expect(prismaMock.aiConversation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { createdBy: "u1", teamId: "team-a" },
      orderBy: { updatedAt: "desc" },
      take: 123,
    }));
  });

  it("normalizes provider model lists and uses the default Base URL when creating providers", async () => {
    await createProvider({
      name: " OpenAI Compatible ",
      apiKey: " sk-test ",
      availableModels: [" gpt-4o ", "gpt-4o", "", " gpt-4.1 "],
      createdBy: "u1",
    });

    expect(prismaMock.aiProvider.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        name: "OpenAI Compatible",
        apiKey: "encrypted:sk-test",
        baseUrl: "https://api.openai.com/v1",
        availableModels: JSON.stringify(["gpt-4o", "gpt-4.1"]),
      }),
    }));
  });

  it.each([
    ["ANTHROPIC", "https://api.anthropic.com/"],
    ["GOOGLE", "https://generativelanguage.googleapis.com/"],
    ["OPENAI", "https://api.openai.com/v1"],
  ])("creates a %s provider with its own default endpoint", async (type, baseUrl) => {
    const native = { name: "Native", type, apiKey: "native-key", createdBy: "u1" };
    if (type !== "OPENAI") await expect(createProvider(native)).rejects.toThrow();
    await createProvider({ ...native, defaultModel: "tested-model" });
    expect(prismaMock.aiProvider.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type, baseUrl }),
    }));
  });

  it("rejects a key rotation if the endpoint shown to the editor has since changed", async () => {
    const expectedEndpoint = { type: "OPENAI_COMPATIBLE", baseUrl: "https://original.example/v1" };
    prismaMock.aiProvider.findFirst.mockResolvedValue({ ...expectedEndpoint, baseUrl: "https://updated.example/v1", apiKey: "old" });
    await expect(updateProvider("p1", "u1", { apiKey: "replacement", expectedEndpoint })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(prismaMock.aiProvider.updateMany).not.toHaveBeenCalled();
  });

  it("requires a replacement key for an origin or type change and guards the endpoint on the write", async () => {
    const endpoint = { type: "OPENAI", baseUrl: "https://api.openai.com/v1" };
    prismaMock.aiProvider.findFirst.mockResolvedValue(endpoint);
    for (const patch of [
      { baseUrl: "https://other.example/v1" }, { type: "OPENAI_COMPATIBLE" },
      { baseUrl: "https://other.example/v1", apiKey: "   " },
    ]) {
      await expect(updateProvider("p1", "u1", patch)).rejects.toThrow(/API [Kk]ey/);
    }
    expect(prismaMock.aiProvider.updateMany).not.toHaveBeenCalled();
    await updateProvider("p1", "u1", { baseUrl: "https://API.OPENAI.com:443/other-path" });
    expect(prismaMock.aiProvider.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", createdBy: "u1", ...endpoint },
      data: { baseUrl: "https://api.openai.com/other-path" },
    });
    await expect(updateProvider("p1", "u1", { type: "ANTHROPIC", apiKey: "new-key" })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await updateProvider("p1", "u1", { type: "ANTHROPIC", apiKey: "new-key", defaultModel: "native-model" });
    expect(prismaMock.aiProvider.updateMany).toHaveBeenLastCalledWith({
      where: { id: "p1", createdBy: "u1", ...endpoint },
      data: { type: "ANTHROPIC", baseUrl: "https://api.anthropic.com/", apiKey: "encrypted:new-key", defaultModel: "native-model" },
    });
  });

  it("rejects private AI provider Base URLs before persistence", async () => {
    await expect(createProvider({
      name: "Local compatible",
      apiKey: "sk-local",
      baseUrl: "http://127.0.0.1:11434/v1",
      createdBy: "u1",
    })).rejects.toThrow(/public HTTP\(S\) address/);

    expect(prismaMock.aiProvider.create).not.toHaveBeenCalled();
  });

  it("normalizes duplicate provider model lists on update", async () => {
    await updateProvider("p1", "u1", {
      availableModels: [" claude-3 ", "claude-3", "", "claude-3.5"],
    });

    expect(prismaMock.aiProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "p1", createdBy: "u1" },
      data: expect.objectContaining({
        availableModels: JSON.stringify(["claude-3", "claude-3.5"]),
      }),
    }));
  });

  it("rejects private AI provider Base URLs on update", async () => {
    await expect(updateProvider("p1", "u1", {
      baseUrl: "http://169.254.169.254/latest/meta-data",
    })).rejects.toThrow(/metadata/);

    expect(prismaMock.aiProvider.update).not.toHaveBeenCalled();
  });

  it("rejects creating a conversation against another user's provider", async () => {
    prismaMock.aiProvider.findFirst.mockResolvedValueOnce(null);

    await expect(
      createConversation({
        providerId: "other-provider",
        model: "gpt-4o",
      }, session),
    ).rejects.toThrow(/不存在|not found/i);

    expect(prismaMock.aiProvider.findFirst).toHaveBeenCalledWith({
      where: { id: "other-provider", createdBy: "u1" },
    });
    expect(prismaMock.aiConversation.create).not.toHaveBeenCalled();
  });

  it("creates conversations only against owned providers and omits apiKey from the include", async () => {
    prismaMock.aiProvider.findFirst.mockResolvedValueOnce({ id: "p1", createdBy: "u1" });

    await createConversation({
      providerId: "p1",
      model: "gpt-4o",
    }, session);

    expect(prismaMock.aiConversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ providerId: "p1", createdBy: "u1", teamId: "team-a" }),
        include: {
          provider: {
            select: expect.not.objectContaining({ apiKey: true }),
          },
        },
      }),
    );
    const createCall = prismaMock.aiConversation.create.mock.calls[0]?.[0] as
      | { include?: { provider?: { select?: { apiKey?: unknown } } } }
      | undefined;
    expect(createCall?.include?.provider?.select?.apiKey).toBeUndefined();
  });

  it("scopes the cascading conversation deletion to both owner and customer", async () => {
    prismaMock.aiConversation.deleteMany.mockResolvedValueOnce({ count: 1 });
    await deleteConversation("c1", session);
    expect(prismaMock.aiConversation.deleteMany).toHaveBeenCalledWith({
      where: { id: "c1", createdBy: "u1", teamId: "team-a" },
    });

    prismaMock.aiConversation.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(deleteConversation("c-missing", session)).rejects.toThrow(/不存在|not found/i);
  });
});

describe("Full auto conversation grants", () => {
  const admin = { ...session, roles: ["admin" as const] };
  const grant = { providerId: "p1", model: "m", automationMode: "FULL_AUTO" as const };
  const now = new Date("2026-12-11T12:00:00Z");
  const key = "ai.maxFullAutoTtlMinutes";
  const stored = (minutes: number) => ({ key, value: String(minutes) });
  const expiresIn = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now });
    prismaMock.aiProvider.findFirst.mockResolvedValue({ id: "p1" });
    prismaMock.$queryRaw.mockResolvedValue([{ updatedAt: now }]);
    prismaMock.aiConversation.create.mockImplementation(({ data }) => ({ id: "c1", ...data }));
    prismaMock.aiConversation.update.mockImplementation(({ data }) => ({ id: "c1", ...data }));
    prismaMock.setting.findUnique.mockReset().mockResolvedValue(null);
  });

  it("reads the setting afresh for creation and every renewal, in both directions", async () => {
    prismaMock.setting.findUnique.mockResolvedValueOnce(stored(60)).mockResolvedValueOnce(stored(60))
      .mockResolvedValueOnce(stored(10_080)).mockResolvedValueOnce(stored(5));
    const week = { automationMode: "FULL_AUTO" as const, automationModeTtlMinutes: 10_080 };
    expect((await createConversation({ ...grant, ...week }, admin)).automationModeExpiresAt).toEqual(expiresIn(60));
    expect((await updateConversation("c1", admin, week)).automationModeExpiresAt).toEqual(expiresIn(60));
    expect((await updateConversation("c1", admin, week)).automationModeExpiresAt).toEqual(expiresIn(10_080));
    expect((await updateConversation("c1", admin, { automationMode: "FULL_AUTO" })).automationModeExpiresAt).toEqual(expiresIn(5));
    expect(prismaMock.setting.findUnique).toHaveBeenCalledTimes(4);
    expect(prismaMock.setting.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { key } }));
  });

  it("starts at half an hour or the ceiling below it, preserves a shorter request and defaults an unset ceiling to four hours", async () => {
    prismaMock.setting.findUnique.mockResolvedValueOnce(stored(60)).mockResolvedValueOnce(stored(20)).mockResolvedValueOnce(stored(60));
    expect((await createConversation(grant, admin)).automationModeExpiresAt).toEqual(expiresIn(30));
    expect((await createConversation(grant, admin)).automationModeExpiresAt).toEqual(expiresIn(20));
    expect((await createConversation({ ...grant, automationModeTtlMinutes: 15 }, admin)).automationModeExpiresAt).toEqual(expiresIn(15));
    expect((await createConversation({ ...grant, automationModeTtlMinutes: 10_080 }, admin)).automationModeExpiresAt).toEqual(expiresIn(240));
  });

  it.each(["failed read", "invalid value"])("refuses to grant or renew on a %s, and leaves other edits usable", async (failure) => {
    if (failure === "failed read") prismaMock.setting.findUnique.mockRejectedValue(new Error("read failed"));
    else prismaMock.setting.findUnique.mockResolvedValue(stored(10_081));
    await expect(createConversation(grant, admin)).rejects.toThrow();
    await expect(updateConversation("c1", admin, { automationMode: "FULL_AUTO" })).rejects.toThrow();
    expect(prismaMock.aiConversation.create).not.toHaveBeenCalled();
    expect(prismaMock.aiConversation.update).not.toHaveBeenCalled();

    // A title change cannot renew or truncate an existing grant, and an operator can always leave Full auto.
    await updateConversation("c1", admin, { title: "Renamed" });
    expect(prismaMock.aiConversation.update.mock.lastCall?.[0].data).not.toHaveProperty("automationModeExpiresAt");
    expect((await updateConversation("c1", admin, { automationMode: "ASSISTED" })).automationModeExpiresAt).toBeNull();
    expect(prismaMock.setting.findUnique).toHaveBeenCalledTimes(2);
  });
});
