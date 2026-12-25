// @vitest-environment node
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instruction } from "@/lib/rdp/protocol";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), getServer: vi.fn(), tunnel: vi.fn(), webSocketServer: vi.fn(), audit: vi.fn(async () => undefined), endpoint: vi.fn(() => "endpoint"), policy: vi.fn(async () => ({ idleTimeoutMs: 0, maxSessionMs: 0 })) }));
vi.mock("ws", () => ({
  WebSocket: { OPEN: 1 },
  WebSocketServer: class { constructor() { return mocks.webSocketServer(); } },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("node:net", () => ({ createConnection: () => mocks.tunnel() }));
vi.mock("@/lib/auth/session", () => ({ getSessionCookieName: () => "session", verifySessionToken: mocks.verify, sessionTokenExpiresAt: () => Date.now() + 3_600_000 }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: () => true }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit }));
vi.mock("@/lib/crypto/service", () => ({ decrypt: () => "isolated-password" }));
vi.mock("@/lib/rdp/certificate", () => ({ rdpCertificateOptions: () => ({}) }));
vi.mock("@/lib/rdp/tickets", () => ({
  checkGuacd: async () => undefined, consumeRdpTicket: () => mocks.getServer(), getRdpServer: mocks.getServer,
  guacdPort: () => 4822, rdpEndpointHash: mocks.endpoint, rdpOriginAllowed: () => true,
}));
vi.mock("@/lib/settings/runtime", () => ({ getRdpSessionRuntimeConfig: () => mocks.policy() }));
vi.mock("@/lib/rdp/features", () => ({ rdpAudioEnabled: () => false, rdpClipboardEnabled: () => false, rdpImageMimetypes: async () => ["image/png"], RDP_AUDIO_MIMETYPES: [] }));

import { setupRdpWebSocket } from "@/lib/rdp/ws";
import { deliverSessionSignout, SESSION_SIGNOUT_MESSAGE_TYPE, sessionTokenHash } from "@/lib/ws/session-signout";

const fakeTunnel = () => {
  const tunnel = Object.assign(new EventEmitter(), {
    write: vi.fn(), pause: vi.fn(), resume: vi.fn(), writable: true, connecting: false, destroyed: false,
    end: vi.fn(), destroy: vi.fn(() => { tunnel.destroyed = true; }),
  });
  return tunnel;
};
type Tunnel = ReturnType<typeof fakeTunnel>;
type FakeWs = EventEmitter & { readyState: number; bufferedAmount: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; ping: ReturnType<typeof vi.fn> };

const written = (tunnel: Tunnel) => tunnel.write.mock.calls.map(([data]) => String(data)).join("");
const sent = (ws: FakeWs) => ws.send.mock.calls.map(([data]) => String(data)).join("");
const says = (tunnel: Tunnel, ...rows: string[][]) => tunnel.emit("data", Buffer.from(rows.map((row) => instruction(...row)).join("")));
const drop = (ws: FakeWs, code = 1006) => { ws.readyState = 3; ws.emit("close", code); };
const closedAudits = () => mocks.audit.mock.calls.filter((call) => (call as unknown[])[1] === "server.rdp.closed").map((call) => (call as unknown[])[2] as { reason: string; seconds: string });

describe("a desktop whose browser connection dropped", () => {
  let stop: (() => void) | undefined;
  let wss: EventEmitter & { clients: Set<unknown>; close: () => void };
  let tunnels: Tunnel[];
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubEnv("SSH_WS_DETACH_TTL_MS", "600000");
    mocks.verify.mockResolvedValue({ userId: "u", roles: ["admin"], currentTeamId: "t", mustChangePassword: false });
    mocks.endpoint.mockReturnValue("endpoint");
    mocks.policy.mockResolvedValue({ idleTimeoutMs: 0, maxSessionMs: 0 });
    tunnels = [];
    mocks.tunnel.mockImplementation(() => { const tunnel = fakeTunnel(); tunnels.push(tunnel); return tunnel; });
    wss = Object.assign(new EventEmitter(), { clients: new Set<unknown>(), close: vi.fn() });
    mocks.webSocketServer.mockReturnValue(wss);
    stop = setupRdpWebSocket(new EventEmitter() as Server);
  });
  afterEach(() => { stop?.(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  /** A browser that presents its ticket for `serverId`: up to where guacd is asked for a desktop. */
  async function browser(serverId = "a") {
    mocks.getServer.mockResolvedValue({ id: serverId, teamId: "t", host: "192.0.2.1", port: 3389, username: "test", rdpPassword: "sealed" });
    const ws: FakeWs = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send: vi.fn(), ping: vi.fn(() => ws.emit("pong")),
      close: vi.fn((code?: number) => { if (ws.readyState === 3) return; ws.readyState = 3; ws.emit("close", code ?? 1005); }),
      terminate: vi.fn(() => { if (ws.readyState === 3) return; ws.readyState = 3; ws.emit("close", 1006); }),
    });
    wss.emit("connection", ws, { url: "/rdp?width=1280&height=800", headers: { cookie: "session=authenticated", origin: "https://hub.test" } });
    await ws.listeners("message")[0]!(Buffer.from("single-use-ticket"), false);
    const tunnel = tunnels.at(-1)!;
    tunnel.emit("connect");
    return { ws, tunnel, types: (...row: string[]) => ws.listeners("message")[0]!(Buffer.from(instruction(...row)), false) };
  }
  /** guacd answers a tunnel's handshake: with a desktop of its own, or as the one that is joined. */
  async function answers(tunnel: Tunnel, id: string) {
    says(tunnel, ["args", "hostname", "password"]);
    await vi.waitFor(() => expect(written(tunnel)).toContain("7.connect"));
    says(tunnel, ["ready", id]);
  }
  async function desktop(serverId = "a", id = `$${serverId}`) {
    const opened = await browser(serverId);
    await answers(opened.tunnel, id);
    return opened;
  }

  it("goes on at guacd, and the returning browser is in it again without a sign-in to Windows", async () => {
    const first = await desktop();
    expect(written(first.tunnel)).toContain(instruction("select", "rdp"));
    expect(written(first.tunnel)).toContain(instruction("connect", "192.0.2.1", "isolated-password"));
    await vi.advanceTimersByTimeAsync(60_000);
    drop(first.ws);
    await vi.advanceTimersByTimeAsync(207_000);
    expect(first.tunnel.end).not.toHaveBeenCalled();

    const back = await browser();
    expect(written(back.tunnel)).toContain(instruction("select", "$a"));
    await answers(back.tunnel, "$a");
    // No password leaves the hub: guacd is signed in already.
    expect(written(back.tunnel)).toContain(instruction("connect", "192.0.2.1", ""));
    // "ready" comes before guacd has let the browser in; the desktop is not given up for that word.
    expect(sent(back.ws)).toBe("");
    expect(first.tunnel.end).not.toHaveBeenCalled();
    says(back.tunnel, ["size", "0", "1280", "800"], ["sync", "7"]);
    expect(sent(back.ws)).toBe(instruction("", "$a") + instruction("size", "0", "1280", "800") + instruction("sync", "7"));
    expect(first.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(back.tunnel.end).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith("u", "server.rdp.connected", { serverId: "a", resumed: "true" }, undefined, "t");
    expect(closedAudits()).toEqual([{ serverId: "a", reason: "browser: 1006; kept 207 s: RDP session taken over by a new connection", seconds: "60" }]);
  });

  it("ends at once when the person closes it", async () => {
    const { tunnel, types } = await desktop();
    await types("disconnect");
    expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits()).toEqual([{ serverId: "a", reason: "browser: disconnect", seconds: "0" }]);
    const next = await browser();
    expect(written(next.tunnel)).toContain(instruction("select", "rdp"));
  });

  it("ends when nobody comes back in time", async () => {
    const { ws, tunnel } = await desktop();
    drop(ws, 1001);
    await vi.advanceTimersByTimeAsync(599_000);
    expect(tunnel.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits()[0]!.reason).toMatch(/^browser: 1001; kept 60\d s: the browser did not come back$/);
  });

  it("ends with its browser connection where desktops are not kept", async () => {
    vi.stubEnv("SSH_WS_DETACH_TTL_MS", "0");
    const { ws, tunnel } = await desktop();
    drop(ws);
    expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits()).toEqual([{ serverId: "a", reason: "browser: 1006", seconds: "0" }]);
  });

  it("is drawn as rarely as guacd can while nobody looks, and guacd is not left without an answer", async () => {
    const { ws, tunnel } = await desktop();
    drop(ws);
    tunnel.write.mockClear();
    says(tunnel, ["img", "1", "12", "0", "image/png", "0", "0"], ["blob", "1", "AAAA"], ["sync", "100"], ["sync", "140"]);
    expect(tunnel.write).not.toHaveBeenCalled();
    expect(tunnel.pause).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(written(tunnel)).toBe(instruction("nop") + instruction("sync", "140"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(written(tunnel)).toBe(instruction("nop") + instruction("sync", "140") + instruction("nop"));
  });

  it("lets go of the keys and the mouse button that were down when the browser went", async () => {
    const { ws, tunnel, types } = await desktop();
    await types("key", "65507", "1");
    await types("key", "97", "1");
    await types("key", "97", "0");
    await types("mouse", "40", "50", "1");
    tunnel.write.mockClear();
    drop(ws);
    expect(written(tunnel)).toBe(instruction("key", "65507", "0") + instruction("mouse", "40", "50", "0"));
  });

  it("ends with the sign-in that opened it", async () => {
    const { ws, tunnel } = await desktop();
    drop(ws);
    deliverSessionSignout("u", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash("authenticated") });
    expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
  });

  it("ends when the person may not use it any more", async () => {
    const { ws, tunnel } = await desktop();
    drop(ws);
    mocks.verify.mockRejectedValue(new Error("revoked"));
    await vi.advanceTimersByTimeAsync(35_000);
    expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits()[0]!.reason).toContain("RDP session authorization expired");
  });

  it("ends when the gateway goes down, so Windows is not left with it, and so does one that is shown", async () => {
    const kept = await desktop("a"), shown = await desktop("b");
    drop(kept.ws);
    await vi.advanceTimersByTimeAsync(5_000);
    // A socket tells of its end later than it is cut.
    shown.ws.terminate.mockImplementation(() => undefined);
    stop!();
    stop = undefined;
    for (const { tunnel } of [kept, shown]) expect(tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits()).toEqual([
      { serverId: "a", reason: "browser: 1006; kept 5 s: the gateway stopped", seconds: "0" },
      { serverId: "b", reason: "gateway: the gateway stopped", seconds: "5" },
    ]);
    // Told nothing, the page takes it for a lost connection and comes back by itself.
    expect(shown.ws.terminate).toHaveBeenCalled();
    expect(sent(shown.ws)).not.toContain("error");
  });

  it("is opened anew after the server's address or account has changed", async () => {
    const first = await desktop();
    drop(first.ws);
    mocks.endpoint.mockReturnValue("another account");
    const back = await browser();
    expect(first.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(written(back.tunnel)).toContain(instruction("select", "rdp"));
  });

  it("is opened anew when guacd does not know it any more, and the browser sees one connection", async () => {
    const first = await desktop();
    drop(first.ws);
    const back = await browser();
    says(back.tunnel, ["error", "No such connection.", "516"]);
    expect(back.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    const anew = tunnels.at(-1)!;
    expect(anew).not.toBe(back.tunnel);
    anew.emit("connect");
    expect(written(anew)).toContain(instruction("select", "rdp"));
    await answers(anew, "$b");
    expect(written(anew)).toContain(instruction("connect", "192.0.2.1", "isolated-password"));
    says(anew, ["sync", "1"]);
    expect(sent(back.ws)).toBe(instruction("", "$b") + instruction("sync", "1"));
    expect(back.ws.close).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalledWith("u", "server.rdp.failed", expect.anything(), undefined, "t");
  });

  it("is opened anew when guacd lets nobody in", async () => {
    const first = await desktop();
    drop(first.ws);
    const back = await browser();
    await answers(back.tunnel, "$a");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(first.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    const anew = tunnels.at(-1)!;
    anew.emit("connect");
    expect(written(anew)).toContain(instruction("select", "rdp"));
    expect(back.ws.close).not.toHaveBeenCalled();
  });

  it("is still there for the next try when the returning connection drops too", async () => {
    const first = await desktop();
    drop(first.ws);
    const brief = await browser();
    await answers(brief.tunnel, "$a");
    drop(brief.ws);
    expect(first.tunnel.end).not.toHaveBeenCalled();
    const back = await browser();
    expect(written(back.tunnel)).toContain(instruction("select", "$a"));
  });

  it("is taken from a window that still shows it only once the other window is in", async () => {
    const first = await desktop();
    const second = await browser();
    await answers(second.tunnel, "$a");
    expect(first.ws.close).not.toHaveBeenCalled();
    says(second.tunnel, ["sync", "1"]);
    expect(sent(first.ws)).toContain(instruction("error", "RDP session taken over by a new connection", "521"));
    expect(first.ws.close).toHaveBeenCalledWith(1000);
  });

  it.each(["earlier", "later"])("belongs to the later of two connections that come for it at once, though guacd lets the %s in first", async (first) => {
    const left = await desktop();
    drop(left.ws);
    const earlier = await browser();
    const later = await browser();
    await answers(earlier.tunnel, "$a");
    await answers(later.tunnel, "$a");
    for (const { tunnel } of first === "earlier" ? [earlier, later] : [later, earlier]) says(tunnel, ["sync", "1"]);
    expect(later.ws.close).not.toHaveBeenCalled();
    expect(sent(later.ws)).toContain(instruction("sync", "1"));
    expect(sent(earlier.ws)).toContain(instruction("error", "RDP session taken over by a new connection", "521"));
    expect(left.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    // Both places the two lost are free again: with this one there is room for two more.
    await desktop("b");
    const third = await desktop("c");
    expect(sent(third.ws)).toContain(instruction("", "$c"));
  });

  it("stays with the window opened last when the earlier one is slower to sign in", async () => {
    const slow = Promise.withResolvers<void>();
    mocks.policy.mockImplementationOnce(async () => { await slow.promise; return { idleTimeoutMs: 0, maxSessionMs: 0 }; });
    const signingIn = browser();
    const later = await browser();
    slow.resolve();
    const earlier = await signingIn;
    expect(sent(earlier.ws)).toContain(instruction("error", "RDP session taken over by a new connection", "521"));
    expect(earlier.ws.close).toHaveBeenCalledWith(1000);
    expect(later.ws.close).not.toHaveBeenCalled();
    await answers(later.tunnel, "$a");
    expect(sent(later.ws)).toContain(instruction("", "$a"));
    // The place of the one that lost was never taken: two more fit beside it.
    await desktop("b");
    const third = await desktop("c");
    expect(sent(third.ws)).toContain(instruction("", "$c"));
  });

  it("gives its place to a desktop on another server before one that is in use", async () => {
    const left = await desktop("a");
    const shown = await desktop("b");
    await desktop("c");
    drop(left.ws);
    const fourth = await desktop("d");
    expect(sent(fourth.ws)).toContain(instruction("", "$d"));
    expect(left.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(shown.ws.close).not.toHaveBeenCalled();
    // Coming back to the one left behind takes a place again: there is none.
    const back = await browser("a");
    expect(sent(back.ws)).toContain(instruction("error", "Too many RDP sessions for this user", "797"));
  });

  it("does not count twice while the browser comes back to it", async () => {
    const left = await desktop("a");
    await desktop("b");
    await desktop("c");
    drop(left.ws);
    const back = await browser("a");
    await answers(back.tunnel, "$a");
    says(back.tunnel, ["sync", "1"]);
    expect(back.ws.close).not.toHaveBeenCalled();
    // Three are open: a fourth finds no place, as before.
    const fourth = await browser("d");
    expect(sent(fourth.ws)).toContain(instruction("error", "Too many RDP sessions for this user", "797"));
  });

  it("reaches the limits of a session as if its browser had never been gone", async () => {
    mocks.policy.mockResolvedValue({ idleTimeoutMs: 0, maxSessionMs: 600_000 });
    const first = await desktop();
    await vi.advanceTimersByTimeAsync(400_000);
    drop(first.ws);
    await vi.advanceTimersByTimeAsync(100_000);
    const back = await browser();
    await answers(back.tunnel, "$a");
    says(back.tunnel, ["sync", "1"]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(back.ws.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent(back.ws)).toContain(instruction("error", "RDP session time limit reached", "2562"));

    mocks.policy.mockResolvedValue({ idleTimeoutMs: 300_000, maxSessionMs: 0 });
    const idle = await desktop("b");
    await idle.types("key", "97", "1");
    await vi.advanceTimersByTimeAsync(200_000);
    drop(idle.ws);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(idle.tunnel.end).toHaveBeenCalledWith(instruction("disconnect"));
    expect(closedAudits().at(-1)!.reason).toContain("RDP idle limit reached");
  });

  it("is over when Windows ends it meanwhile", async () => {
    const first = await desktop();
    drop(first.ws);
    says(first.tunnel, ["error", "Disconnected by other connection.", "521"]);
    expect(closedAudits()[0]!.reason).toContain("Windows ended the session");
    const back = await browser();
    expect(written(back.tunnel)).toContain(instruction("select", "rdp"));
  });
});
