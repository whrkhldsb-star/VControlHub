import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));
vi.mock("../service", () => ({ getSetting: vi.fn(async () => "stored-secret") }));

import { findQqSender, linkQqAccount } from "../qq-binding";

/** QQ's gateway as the hub sees it: what the hub sent, and a way to say something. */
class Gateway extends EventTarget {
  sent: Array<{ op: number; d: unknown }> = [];
  closed = false;
  constructor(readonly url: string) { super(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  say(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
}

let gateway: Gateway | null = null;
const requests: Array<{ url: string; body: unknown }> = [];
let gatewayAddress = "wss://api.bot.qq.com/websocket/";
const connect = (url: string) => (gateway = new Gateway(url)) as unknown as WebSocket;
const opened = () => vi.waitFor(() => { if (!gateway) throw new Error("not connected"); return gateway; });
const chat = (content: string, sender = "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4") => ({ op: 0, s: 7, t: "C2C_MESSAGE_CREATE", d: { id: "m", content, author: { user_openid: sender } } });

let bots = 0;
const bot = () => ({ appId: `2030${bots += 1}`, appSecret: "secret" });

beforeEach(() => {
  gateway = null;
  gatewayAddress = "wss://api.bot.qq.com/websocket/";
  requests.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json(url.endsWith("/gateway") ? { url: gatewayAddress } : url.includes("/messages") ? { id: "m" } : { access_token: "T", expires_in: 7200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("finding the QQ account that sent the code", () => {
  it("identifies itself, passes over other messages and answers with the sender's openid", async () => {
    const found = findQqSender(bot(), "483920", new AbortController().signal, connect);
    const socket = await opened();
    expect(socket.url).toBe("wss://api.bot.qq.com/websocket/");
    socket.say({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(socket.sent).toEqual([{ op: 2, d: { token: "QQBot T", intents: 1 << 25, shard: [0, 1], properties: {} } }]);
    socket.say({ op: 0, s: 1, t: "READY", d: { session_id: "x" } });
    socket.say(chat("你好", "SOMEBODYELSE0000"));
    socket.say(chat(" 483920 "));
    await expect(found).resolves.toBe("A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4");
    expect(socket.closed).toBe(true);
  });

  it("answers null when the wait ends first", async () => {
    const wait = new AbortController();
    const found = findQqSender(bot(), "483920", wait.signal, connect);
    const socket = await opened();
    wait.abort();
    await expect(found).resolves.toBeNull();
    expect(socket.closed).toBe(true);
  });

  it("fails when the gateway refuses the bot, hangs up or is not QQ's", async () => {
    const refused = findQqSender(bot(), "483920", new AbortController().signal, connect);
    (await opened()).say({ op: 9, d: false });
    await expect(refused).rejects.toThrow("refused the bot");
    gateway = null;
    const dropped = findQqSender(bot(), "483920", new AbortController().signal, connect);
    (await opened()).dispatchEvent(Object.assign(new Event("close"), { code: 4014 }));
    await expect(dropped).rejects.toThrow("closed the connection (4014)");
    for (const address of ["ws://api.bot.qq.com/", "wss://evilqq.com/", "nonsense"]) {
      gatewayAddress = address;
      await expect(findQqSender(bot(), "483920", new AbortController().signal, connect)).rejects.toThrow("no gateway address");
    }
  });
});

describe("linking the account for the settings page", () => {
  it("takes the stored secret for a masked one and tells the sender in the chat", async () => {
    vi.stubGlobal("WebSocket", vi.fn(function open(url: string) { return connect(url); }));
    const input = { ...bot(), appSecret: "***", code: "483920" };
    const linked = linkQqAccount(input, new AbortController().signal);
    (await opened()).say(chat("483920"));
    await expect(linked).resolves.toBe("A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4");
    expect(requests[0]!.body).toEqual({ appId: input.appId, clientSecret: "stored-secret" });
    expect(requests.at(-1)).toMatchObject({ url: "https://api.bot.qq.com/v2/users/A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4/messages" });
  });

  it("says in a sentence why it could not", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: 100016, message: "invalid appid or secret" })));
    await expect(linkQqAccount({ ...bot(), code: "483920" }, new AbortController().signal)).rejects.toThrow("绑定失败：QQ: invalid appid or secret");
  });
});
