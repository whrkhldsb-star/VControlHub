import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: { app: { baseUrl: "https://hub.example" as string | undefined } },
  rows: [] as Array<{ key: string; value: string }>,
  settings: {} as Record<string, string>,
  sendAlertEmail: vi.fn(), sendAlertTelegram: vi.fn(), sendWeChatMessage: vi.fn(), sendQqMessage: vi.fn(),
  findRequest: vi.fn(),
}));
vi.mock("@/lib/config/env", () => ({ config: mocks.config }));
vi.mock("@/lib/db", () => ({ prisma: { setting: { findMany: vi.fn(async () => mocks.rows) }, commandRequest: { findUnique: mocks.findRequest } } }));
vi.mock("@/lib/settings/service", () => ({
  getSetting: vi.fn(async (key: string) => mocks.settings[key] ?? ""),
  getSettings: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, mocks.settings[key] ?? ""]))),
}));
vi.mock("@/lib/settings/background-locale", () => ({ withPlatformCopyLocale: (action: () => Promise<unknown>) => action() }));
vi.mock("@/lib/settings/push-transport", () => ({ sendWeChatMessage: mocks.sendWeChatMessage, sendQqMessage: mocks.sendQqMessage, weChatServiceName: () => "PushPlus" }));
vi.mock("../email", () => ({ sendAlertEmail: mocks.sendAlertEmail }));
vi.mock("../telegram", () => ({ sendAlertTelegram: mocks.sendAlertTelegram }));

import { configuredPlatformChannels, sendToPlatformChannel } from "../platform-channels";
import { pushWaitingCommand, pushWhatWaits } from "../waiting-push";

const message = { title: "告警", message: "CPU 95%", contextLines: ["服务器：web-1"], path: "/alert-rules?incident=1" };
const row = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => ({ key, value }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config.app.baseUrl = "https://hub.example";
  mocks.settings = {};
  mocks.rows = [];
  mocks.sendAlertEmail.mockResolvedValue({ accepted: ["ops@example.com"], rejected: ["old@example.com"] });
  mocks.sendAlertTelegram.mockResolvedValue({ accepted: [{ chatId: "1" }], rejected: [{ chatId: "2", reason: "chat not found" }] });
  mocks.sendWeChatMessage.mockResolvedValue(undefined);
  mocks.sendQqMessage.mockResolvedValue(undefined);
});

describe("the channels to the platform's own recipients", () => {
  it("gives each the message with a link it can open, and says who got it", async () => {
    mocks.settings = { "wechat.enabled": "true", "wechat.service": "pushplus", "wechat.key": "k", "qq.enabled": "true", "qq.appId": "1", "qq.appSecret": "s", "qq.openId": "AAAA,BBBB" };
    mocks.sendQqMessage.mockImplementation(async (_bot: unknown, openId: string) => { if (openId === "BBBB") throw new Error("QQ: 无好友关系"); });
    const link = "https://hub.example/alert-rules?incident=1";

    await expect(sendToPlatformChannel("email", message)).resolves.toEqual({ accepted: ["ops@example.com"], rejected: [{ target: "old@example.com", reason: "收件服务器拒收了该地址" }] });
    await expect(sendToPlatformChannel("telegram", message)).resolves.toEqual({ accepted: ["1"], rejected: [{ target: "2", reason: "chat not found" }] });
    await expect(sendToPlatformChannel("wechat", message)).resolves.toEqual({ accepted: ["PushPlus"], rejected: [] });
    await expect(sendToPlatformChannel("qq", message)).resolves.toEqual({ accepted: ["AAAA"], rejected: [{ target: "BBBB", reason: "QQ: 无好友关系" }] });

    expect(mocks.sendAlertEmail).toHaveBeenCalledWith({ title: "告警", message: "CPU 95%", contextLines: ["服务器：web-1", link] });
    expect(mocks.sendAlertTelegram).toHaveBeenCalledWith({ title: "告警", message: "CPU 95%", contextLines: ["服务器：web-1", link] });
    expect(mocks.sendWeChatMessage).toHaveBeenCalledWith("pushplus", "k", { title: "告警", text: "CPU 95%\n服务器：web-1", link });
    expect(mocks.sendQqMessage).toHaveBeenCalledWith({ appId: "1", appSecret: "s" }, "AAAA", { title: "告警", text: "CPU 95%\n服务器：web-1", link });
  });

  it("leaves the link out where the platform does not know its address", async () => {
    mocks.config.app.baseUrl = undefined;
    mocks.settings = { "wechat.enabled": "true", "wechat.key": "k" };
    await sendToPlatformChannel("wechat", message);
    expect(mocks.sendWeChatMessage).toHaveBeenCalledWith("serverchan", "k", expect.objectContaining({ link: undefined }));
  });

  it("refuses a channel that is off or lacks something", async () => {
    await expect(sendToPlatformChannel("wechat", message)).rejects.toThrow("微信推送未启用");
    await expect(sendToPlatformChannel("qq", message)).rejects.toThrow("QQ 推送未启用");
    mocks.settings = { "wechat.enabled": "true", "qq.enabled": "true", "qq.appId": "1", "qq.appSecret": "s" };
    await expect(sendToPlatformChannel("wechat", message)).rejects.toThrow("请填写微信推送服务的密钥");
    await expect(sendToPlatformChannel("qq", message)).rejects.toThrow("请先绑定接收消息的 QQ");
  });

  it("names the channels that are switched on and complete", async () => {
    mocks.rows = row({ "smtp.enabled": "true", "smtp.host": "smtp.example.com", "telegram.enabled": "true", "telegram.botToken": "x", "telegram.chatId": "1", "wechat.enabled": "false", "wechat.key": "x", "qq.enabled": "true", "qq.appId": "1", "qq.appSecret": "x", "qq.openId": "AAAA" });
    await expect(configuredPlatformChannels()).resolves.toEqual(["telegram", "qq"]);
  });
});

describe("telling what waits on the outside channels", () => {
  const on = () => {
    mocks.settings = { "alerts.pushApprovals": "true", "wechat.enabled": "true", "wechat.key": "k", "telegram.enabled": "true" };
    mocks.rows = row({ "wechat.enabled": "true", "wechat.key": "k", "telegram.enabled": "true", "telegram.botToken": "x", "telegram.chatId": "1" });
  };
  const request = { title: "清理旧版本", command: "rm -rf /srv/app-old", riskLevel: "high", status: "PENDING_APPROVAL", _count: { targets: 2 }, targets: [{ server: { name: "web-1" } }, { server: { name: "web-2" } }] };

  it("sends nothing until an administrator turned it on", async () => {
    on();
    delete mocks.settings["alerts.pushApprovals"];
    mocks.findRequest.mockResolvedValue(request);
    await pushWaitingCommand("r1", "/requests?requestId=r1");
    expect(mocks.findRequest).not.toHaveBeenCalled();
    expect(mocks.sendWeChatMessage).not.toHaveBeenCalled();
  });

  it("says what waits, how risky it is and where, on every channel that works", async () => {
    on();
    mocks.sendAlertTelegram.mockRejectedValue(new Error("down"));
    mocks.findRequest.mockResolvedValue(request);
    await pushWaitingCommand("r1", "/requests?requestId=r1");
    expect(mocks.sendWeChatMessage).toHaveBeenCalledWith("serverchan", "k", { title: "有命令等你审批", text: "“清理旧版本”等待审批（高风险）\n服务器：web-1、web-2", link: "https://hub.example/requests?requestId=r1" });
  });

  it("leaves out a title that repeats the command, and a request decided in the meantime", async () => {
    on();
    mocks.findRequest.mockResolvedValue({ ...request, title: "rm -rf /srv/app-old", _count: { targets: 9 } });
    await pushWaitingCommand("r1", "/requests?requestId=r1");
    expect(mocks.sendWeChatMessage.mock.lastCall![2].text).toBe("“命令请求”等待审批（高风险）\n服务器：web-1、web-2 等 9 台");
    mocks.findRequest.mockResolvedValue({ ...request, status: "APPROVED" });
    await pushWaitingCommand("r1", "/requests?requestId=r1");
    await pushWhatWaits(() => null);
    expect(mocks.sendWeChatMessage).toHaveBeenCalledOnce();
  });
});
