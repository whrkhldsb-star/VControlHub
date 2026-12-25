import { beforeEach, describe, expect, it, vi } from "vitest";

const { linkQqAccount, requireApiPermission, withRateLimit } = vi.hoisted(() => ({ linkQqAccount: vi.fn(), requireApiPermission: vi.fn(), withRateLimit: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission }));
vi.mock("@/lib/settings/qq-binding", () => ({ linkQqAccount }));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({ ...await original<typeof import("@/lib/http/rate-limit-presets")>(), withRateLimit }));

const { POST } = await import("../route");
const post = (body: unknown) => POST(new Request("http://localhost/api/settings/qq-binding", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("POST /api/settings/qq-binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withRateLimit.mockResolvedValue({ allowed: true });
    requireApiPermission.mockResolvedValue({ session: { userId: "u1", username: "alice", roles: ["admin"], currentTeamId: null } });
  });

  it("answers with the openid of whoever sent the code, or null", async () => {
    linkQqAccount.mockResolvedValueOnce("A1B2C3D4E5F6A1B2").mockResolvedValueOnce(null);
    const input = { appId: "102012345", appSecret: "***", code: "483920" };
    const response = await post(input);
    expect([response.status, await response.json()]).toEqual([200, { openId: "A1B2C3D4E5F6A1B2" }]);
    expect(linkQqAccount).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    expect(await (await post(input)).json()).toEqual({ openId: null });
    expect(requireApiPermission.mock.calls[0]).toContain("user:manage");
  });

  it("takes nothing but a bot and a six-digit code", async () => {
    for (const body of [{}, { appId: "abc", appSecret: "s", code: "483920" }, { appId: "1", appSecret: "", code: "483920" }, { appId: "1", appSecret: "s", code: "4839" }, { appId: "1", appSecret: "s", code: "483920", url: "x" }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(linkQqAccount).not.toHaveBeenCalled();
  });
});
