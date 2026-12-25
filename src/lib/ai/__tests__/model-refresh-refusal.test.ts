import { beforeEach, describe, expect, it, vi } from "vitest";

import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { AiProviderHttpError } from "../provider-errors";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  updateMany: vi.fn(async () => ({ count: 1 })),
  fetchModels: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { aiProvider: { findFirst: mocks.findFirst, updateMany: mocks.updateMany } } }));
vi.mock("../provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider-http")>()),
  fetchProviderModels: mocks.fetchModels,
}));
vi.mock("../service-crud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../service-crud")>()),
  safeDecryptApiKey: () => "revoked-key",
}));

import { fetchModelsFromProvider } from "../service-runtime";

const saved = {
  id: "p1", type: "OPENAI_COMPATIBLE", baseUrl: "https://api.example.test/v1", apiKey: "enc",
  availableModels: '["saved-a","saved-b"]', defaultModel: "saved-a", updatedAt: new Date(),
};

describe("refreshing a saved provider's models", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockResolvedValue(saved);
  });

  it("says the provider refused the saved key and offers the saved list only with that reason", async () => {
    mocks.fetchModels.mockRejectedValueOnce(new AiProviderHttpError("private", 401, '{"error":{"message":"Incorrect API key provided"}}', null));

    const result = await withApiCopyLocale("zh", () => fetchModelsFromProvider("p1", "u1"));

    expect(result.models.map((model) => model.id)).toEqual(["saved-a", "saved-b"]);
    expect(result.fallbackReason).toMatch(/401/);
    expect(result.fallbackReason).toMatch(/API Key/);
    expect(result.fallbackReason).not.toContain("Incorrect API key provided");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("gives a reason for an unreachable provider too, and the default model when nothing was saved", async () => {
    mocks.findFirst.mockResolvedValue({ ...saved, availableModels: "[]" });
    mocks.fetchModels.mockRejectedValueOnce(new Error("Unable to connect to AI provider"));

    const result = await withApiCopyLocale("zh", () => fetchModelsFromProvider("p1", "u1"));

    expect(result.models.map((model) => model.id)).toEqual(["saved-a"]);
    expect(result.fallbackReason).toBe("获取模型列表失败");
  });

  it("returns the provider's own list without a reason, and saves it", async () => {
    mocks.fetchModels.mockResolvedValueOnce([{ id: "live-b" }, { id: "live-a" }]);

    const result = await fetchModelsFromProvider("p1", "u1");

    expect(result.models.map((model) => model.id)).toEqual(["live-a", "live-b"]);
    expect(result.fallbackReason).toBeUndefined();
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "p1", updatedAt: saved.updatedAt }, data: { availableModels: '["live-a","live-b"]' } });
  });
});
