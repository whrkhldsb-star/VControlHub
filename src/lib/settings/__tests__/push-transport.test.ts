import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendQqMessage, sendWeChatMessage } from "../push-transport";

const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
let answers: Array<{ status?: number; body: unknown }> = [];

beforeEach(() => {
  calls.length = 0;
  answers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    const { status = 200, body } = answers.shift() ?? { body: {} };
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const message = { title: "告警：web-1\nCPU", text: "CPU 使用率 95%\n服务器：web-1", link: "https://hub.example/alert-rules?incident=1" };

describe("messages to WeChat", () => {
  it("writes to Server酱 with a short title and every line of the message on its own", async () => {
    answers = [{ body: { code: 0, message: "" } }];
    await sendWeChatMessage("serverchan", "SCT123Tabcdef", { ...message, title: "标".repeat(40) });
    expect(calls[0]!.url).toBe("https://sctapi.ftqq.com/SCT123Tabcdef.send");
    expect(calls[0]!.body.title).toBe("标".repeat(32));
    expect(calls[0]!.body.desp).toBe(`${"标".repeat(40)}\n\nCPU 使用率 95%\n\n服务器：web-1\n\nhttps://hub.example/alert-rules?incident=1`);
  });

  it("reaches a key of Server酱³ on the host of its account", async () => {
    answers = [{ body: { code: 0, message: "SUCCESS" } }];
    await sendWeChatMessage("serverchan", "sctp42tabcdef", message);
    expect(calls[0]!.url).toBe("https://42.push.ft07.com/send/sctp42tabcdef.send");
    expect(calls[0]!.body.title).toBe("告警：web-1 CPU");
  });

  it("writes to PushPlus and to a WeCom group", async () => {
    answers = [{ body: { code: 200, msg: "请求成功", data: "1" } }, { body: { errcode: 0, errmsg: "ok" } }];
    await sendWeChatMessage("pushplus", "token0123456789", message);
    await sendWeChatMessage("wecom", "0000-key", message);
    expect(calls[0]).toMatchObject({ url: "https://www.pushplus.plus/send", body: { token: "token0123456789", title: "告警：web-1 CPU", template: "txt", channel: "wechat" } });
    expect(calls[1]).toMatchObject({ url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=0000-key", body: { msgtype: "text" } });
    expect((calls[1]!.body.text as { content: string }).content).toContain("服务器：web-1\nhttps://hub.example");
  });

  it.each([
    ["serverchan", { status: 400, body: { message: "[AUTH]错误的Key", code: 40001, info: "错误的Key" } }, "Server酱: [AUTH]错误的Key"],
    ["serverchan", { body: { error: "sendkey not found", code: 10003 } }, "Server酱: sendkey not found"],
    ["pushplus", { body: { code: 903, data: "无效的用户token", msg: "用户令牌不正确" } }, "PushPlus: 用户令牌不正确: 无效的用户token"],
    ["wecom", { body: { errcode: 93000, errmsg: "invalid webhook url" } }, "WeCom: invalid webhook url"],
    ["pushplus", { status: 502, body: "<html>bad gateway</html>" }, "PushPlus: HTTP 502"],
  ] as const)("says why %s refused", async (service, answer, reason) => {
    answers = [answer];
    await expect(sendWeChatMessage(service, "0123456789abcdef", message)).rejects.toThrow(reason);
  });
});

describe("messages to QQ", () => {
  let bots = 0;
  /** Each test its own bot: a token is kept for as long as it is good. */
  const bot = () => ({ appId: `1020${bots += 1}`, appSecret: "secret" });
  const token = { body: { access_token: "T", expires_in: "7200" } };

  it("signs in once for several messages", async () => {
    const own = bot();
    answers = [token, { body: { id: "m1" } }, { body: { id: "m2" } }];
    await sendQqMessage(own, "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4", message);
    await sendQqMessage(own, "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4", { title: "二", text: "" });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.bot.qq.com/app/getAppAccessToken",
      "https://api.bot.qq.com/v2/users/A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4/messages",
      "https://api.bot.qq.com/v2/users/A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4/messages",
    ]);
    expect(calls[0]!.body).toEqual({ appId: own.appId, clientSecret: "secret" });
    expect(calls[1]!.headers.Authorization).toBe("QQBot T");
    expect(calls[1]!.body).toEqual({ content: "告警：web-1\nCPU\nCPU 使用率 95%\n服务器：web-1\nhttps://hub.example/alert-rules?incident=1", msg_type: 0 });
    expect(calls[2]!.body).toEqual({ content: "二", msg_type: 0 });
  });

  it("sends the message without its link when the bot may not send addresses", async () => {
    answers = [token, { status: 400, body: { message: "消息包含未报备的链接", err_code: 40034028 } }, { body: { id: "m1" } }];
    await sendQqMessage(bot(), "A1B2C3D4E5F6A1B2", message);
    expect(calls[2]!.body.content).toBe("告警：web-1\nCPU\nCPU 使用率 95%\n服务器：web-1");
  });

  it("says why a bot or a message was refused, and signs in anew after a refused token", async () => {
    answers = [{ body: { code: 100016, message: "invalid appid or secret" } }];
    await expect(sendQqMessage(bot(), "A1B2C3D4E5F6A1B2", message)).rejects.toThrow("QQ: invalid appid or secret");
    const own = bot();
    answers = [token, { status: 401, body: { message: "AccessToken无效或过期", err_code: 40011027 } }, token, { status: 400, body: { message: "无好友关系", err_code: 40054004 } }];
    await expect(sendQqMessage(own, "A1B2C3D4E5F6A1B2", { title: "一", text: "" })).rejects.toThrow("QQ: AccessToken无效或过期 (40011027)");
    await expect(sendQqMessage(own, "A1B2C3D4E5F6A1B2", { title: "一", text: "" })).rejects.toThrow("QQ: 无好友关系 (40054004)");
  });
});
