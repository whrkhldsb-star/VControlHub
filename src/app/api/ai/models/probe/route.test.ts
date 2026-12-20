// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { AiProviderHttpError } from "@/lib/ai/provider-errors";
import { fetchModelsFromCredentials } from "@/lib/ai/service";
import { POST } from "./route";

vi.mock("@/lib/ai/service", () => ({ fetchModelsFromCredentials: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: async () => ({ session: { userId: "operator", username: "operator", roles: ["admin"] } }),
}));

describe("model probe guidance", () => {
  it.each([
    ["zh", 401, /API Key.*权限/],
    ["en", 403, /API key.*permission/],
    ["zh", 404, /Base URL.*接口类型/],
    ["en", 404, /Base URL.*provider type/],
    ["en", 429, /rate limiting/],
    ["zh", 503, /暂时不可用/],
  ] as const)("explains provider HTTP %s %s without echoing diagnostics", async (locale, status, expected) => {
    vi.mocked(fetchModelsFromCredentials).mockRejectedValueOnce(new AiProviderHttpError("private", status, "private", null));
    const response = await POST(new Request("http://local/api/ai/models/probe", {
      method: "POST",
      headers: { "content-type": "application/json", "accept-language": locale },
      body: JSON.stringify({ apiKey: "test-key", baseUrl: "https://api.example.test" }),
    }));
    expect(response.status).toBe(400);
    const { message, error } = await response.json();
    expect(error).toBe(message);
    expect(message).toMatch(expected);
    expect(message).toContain(String(status));
    expect(message).not.toContain("private");
  });
});
