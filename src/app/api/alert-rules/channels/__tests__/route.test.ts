import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireApiPermission: vi.fn(), platformRuleChannels: vi.fn(), addChannelToPlatformRules: vi.fn(), auditUserAction: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/alert/rule-channels", () => ({ platformRuleChannels: mocks.platformRuleChannels, addChannelToPlatformRules: mocks.addChannelToPlatformRules }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));

const route = await import("../route");
const session = { userId: "u1", username: "alice", roles: ["admin"], permissions: ["notification:manage"], currentTeamId: null };
const post = (body: unknown) => route.POST(new Request("http://hub.test/api/alert-rules/channels", {
  method: "POST", headers: { "content-type": "application/json", origin: "http://hub.test" }, body: JSON.stringify(body),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiPermission.mockResolvedValue({ session });
});

describe("/api/alert-rules/channels", () => {
  it("says how many platform rules send to each channel that is set up", async () => {
    mocks.platformRuleChannels.mockResolvedValue([{ channel: "wechat", rules: 5, using: 0 }]);
    const response = await route.GET(new Request("http://hub.test/api/alert-rules/channels"));
    expect(await response.json()).toEqual({ channels: [{ channel: "wechat", rules: 5, using: 0 }] });
    expect(mocks.requireApiPermission.mock.calls[0]?.[0]).toBe("notification:manage");
  });

  it("adds a channel and leaves an entry for each rule it changed", async () => {
    mocks.addChannelToPlatformRules.mockResolvedValue([
      { id: "r1", name: "离线", metric: "server_offline", notifyChannels: ["in_app", "wechat"] }, { id: "r2", name: "CPU", metric: "cpu_usage", notifyChannels: ["in_app", "wechat"], teamId: "own" },
    ]);
    const response = await post({ channel: "wechat" });
    expect(await response.json()).toEqual({ changed: 2 });
    expect(mocks.addChannelToPlatformRules).toHaveBeenCalledWith("wechat", session);
    expect(mocks.auditUserAction).toHaveBeenCalledTimes(2);
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "alert_rule.update", expect.objectContaining({ ruleId: "r2", addedChannel: "wechat" }), undefined, "own");
  });

  it("refuses what is no channel of the platform", async () => {
    for (const channel of ["webhook", "in_app", "sms"]) expect((await post({ channel })).status).toBe(400);
    expect(mocks.addChannelToPlatformRules).not.toHaveBeenCalled();
  });
});
