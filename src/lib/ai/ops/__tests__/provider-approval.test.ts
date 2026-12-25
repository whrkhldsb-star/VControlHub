import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ setting: { findMany: vi.fn() }, aiProvider: { findFirst: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: db }));

const { AI_OPS_BINDING_KEY, loadBoundAiOpsProvider, serializeAiOpsProviderBinding } = await import("../provider-binding");

const provider = { id: "p1", createdBy: "admin", type: "OPENAI_COMPATIBLE" as const, baseUrl: "https://ai.example/v1", defaultModel: "model-a" };
const approvedAs = (binding: string) => db.setting.findMany.mockResolvedValue([{ key: "ai.ops.provider", value: "p1" }, { key: AI_OPS_BINDING_KEY, value: binding }]);

describe("the approval of the provider a scan sends the fleet's state to", () => {
  beforeEach(() => { db.aiProvider.findFirst.mockResolvedValue(provider); });

  it("outlives another default model, which goes to the same recipient", async () => {
    approvedAs(serializeAiOpsProviderBinding({ ...provider, defaultModel: "model-b" }));
    expect(await loadBoundAiOpsProvider("p1")).toBe(provider);
  });

  it("is still valid when it was given while it named the model as well", async () => {
    const fingerprint = createHash("sha256").update(JSON.stringify([provider.type, provider.baseUrl, provider.defaultModel])).digest("hex");
    approvedAs(JSON.stringify({ providerId: "p1", ownerId: "admin", fingerprint }));
    expect(await loadBoundAiOpsProvider("p1")).toBe(provider);
  });

  it.each([
    ["the address changed", { baseUrl: "https://elsewhere.example/v1" }],
    ["the provider changed hands", { createdBy: "someone" }],
    ["the kind of provider changed", { type: "ANTHROPIC" as const }],
  ])("ends when %s", async (_case, change) => {
    approvedAs(serializeAiOpsProviderBinding({ ...provider, ...change }));
    expect(await loadBoundAiOpsProvider("p1")).toBeNull();
  });

  it("does not exist for a provider chosen before approvals were stored", async () => {
    db.setting.findMany.mockResolvedValue([{ key: "ai.ops.provider", value: "p1" }]);
    expect(await loadBoundAiOpsProvider("p1")).toBeNull();
  });
});
