import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, sendWeChatMessage, sendQqMessage } = vi.hoisted(() => ({
  db: { setting: { findMany: vi.fn() } },
  sendWeChatMessage: vi.fn(),
  sendQqMessage: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("../push-transport", () => ({ sendWeChatMessage, sendQqMessage, weChatServiceName: () => "Server酱" }));

import { encrypt } from "@/lib/crypto/service";
import { validateSettingBindings } from "../bindings";
import { pushKeyFrom } from "../channel-values";
import { normalizeStoredSetting, testNotificationChannel } from "../service";

const user = { username: "admin" };
const stored = (rows: Record<string, string>) => db.setting.findMany.mockResolvedValue(Object.entries(rows).map(([key, value]) => ({ key, value })));

beforeEach(() => {
  vi.clearAllMocks();
  sendWeChatMessage.mockResolvedValue(undefined);
  sendQqMessage.mockResolvedValue(undefined);
  stored({});
});

describe("the key of a WeChat push service", () => {
  it.each([
    ["SCT123Tabcdef", "SCT123Tabcdef"],
    [" https://sctapi.ftqq.com/SCT123Tabcdef.send?title=x ", "SCT123Tabcdef"],
    ["https://42.push.ft07.com/send/sctp42tabcdef.send", "sctp42tabcdef"],
    ["https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa", "693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa"],
    ["https://www.pushplus.plus/send/0123456789abcdef", "0123456789abcdef"],
  ])("is taken out of %s", (pasted, key) => {
    expect(pushKeyFrom(pasted)).toBe(key);
    expect(normalizeStoredSetting("wechat.key", pasted)).toBe(key);
  });

  it("is refused when it cannot be one", () => {
    for (const value of ["short", "有中文的密钥哦哦", "a b c d e f g h"]) expect(() => normalizeStoredSetting("wechat.key", value)).toThrow();
    expect(normalizeStoredSetting("wechat.key", "")).toBe("");
  });
});

describe("switching a channel on", () => {
  const save = (current: Record<string, string>, writes: Record<string, string>) => () => validateSettingBindings(new Map(Object.entries(current)), new Map(Object.entries(writes)));

  it("takes what the channel cannot send without", () => {
    expect(save({}, { "wechat.enabled": "true" })).toThrow("请填写微信推送服务的密钥");
    expect(save({}, { "wechat.enabled": "true", "wechat.key": "SCT123Tabcdef" })).not.toThrow();
    expect(save({ "wechat.key": "sealed" }, { "wechat.enabled": "true" })).not.toThrow();
    const bot = { "qq.appId": "102012345", "qq.appSecret": "secret" };
    expect(save({}, { "qq.enabled": "true", "qq.openId": "A1B2C3D4E5F6A1B2" })).toThrow("请填写 QQ 机器人的 AppID 和 AppSecret");
    expect(save({}, { "qq.enabled": "true", ...bot })).toThrow("请先绑定接收消息的 QQ");
    expect(save({}, { "qq.enabled": "true", ...bot, "qq.openId": "A1B2C3D4E5F6A1B2" })).not.toThrow();
    expect(save({}, { "qq.enabled": "false" })).not.toThrow();
  });

  it("does not hand the stored key to another service or bot", () => {
    const current = { "wechat.service": "serverchan", "wechat.key": encrypt("SCT123Tabcdef"), "qq.appId": "102012345", "qq.appSecret": encrypt("secret") };
    expect(save(current, { "wechat.service": "pushplus" })).toThrow();
    expect(save(current, { "wechat.service": "pushplus", "wechat.key": "0123456789abcdef" })).not.toThrow();
    expect(save(current, { "qq.appId": "102099999" })).toThrow();
  });
});

describe("a test message with the values on the page", () => {
  it("goes to WeChat with an unsaved key, or with the stored one to the service it was saved for", async () => {
    await expect(testNotificationChannel("wechat", { "wechat.service": "serverchan", "wechat.key": "https://sctapi.ftqq.com/SCT123Tabcdef.send" }, user)).resolves.toEqual({ ok: true, delivered: ["Server酱"], failed: [] });
    expect(sendWeChatMessage).toHaveBeenLastCalledWith("serverchan", "SCT123Tabcdef", { title: expect.any(String), text: expect.stringContaining("admin") });

    stored({ "wechat.service": "serverchan", "wechat.key": encrypt("SCT999Tstored") });
    await testNotificationChannel("wechat", { "wechat.service": "serverchan", "wechat.key": "***" }, user);
    expect(sendWeChatMessage).toHaveBeenLastCalledWith("serverchan", "SCT999Tstored", expect.anything());
    await expect(testNotificationChannel("wechat", { "wechat.service": "pushplus", "wechat.key": "***" }, user)).rejects.toThrow("推送服务已修改");
    expect(sendWeChatMessage).toHaveBeenCalledTimes(2);
  });

  it("goes to every QQ recipient and says who did not get it, without the secret", async () => {
    sendQqMessage.mockImplementation(async (_bot: unknown, openId: string) => { if (openId.startsWith("B")) throw new Error("QQ: 无好友关系 for topsecret"); });
    const result = await testNotificationChannel("qq", { "qq.appId": "102012345", "qq.appSecret": "topsecret", "qq.openId": "A1B2C3D4E5F6A1B2\nB1B2C3D4E5F6A1B2" }, user);
    expect(result).toEqual({ ok: false, delivered: ["A1B2C3D4E5F6A1B2"], failed: [{ target: "B1B2C3D4E5F6A1B2", reason: "QQ: 无好友关系 for ***" }] });
  });

  it("asks for what is missing", async () => {
    await expect(testNotificationChannel("wechat", {}, user)).rejects.toThrow("请填写微信推送服务的密钥");
    await expect(testNotificationChannel("qq", { "qq.appId": "102012345" }, user)).rejects.toThrow("AppSecret");
    await expect(testNotificationChannel("qq", { "qq.appId": "102012345", "qq.appSecret": "s" }, user)).rejects.toThrow("请先绑定接收消息的 QQ");
  });
});
