import { afterEach, describe, expect, it, vi } from "vitest";
import Guacamole from "guacamole-common-js";
import { createRdpTunnel, rdpTicketError, rdpTicketRefusal, rdpWebSocketUrl } from "../rdp-tunnel";

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string, readonly protocol: string) { Socket.current = this; }
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("RDP browser tunnel", () => {
  it("keeps tickets out of URLs and sends them only in the first WS frame", () => {
    vi.stubGlobal("WebSocket", Socket);
    const url = rdpWebSocketUrl({ protocol: "https:", host: "example.test" });
    expect(url).toBe("wss://example.test/rdp");
    // The start size may ride in the URL; the ticket never does.
    expect(rdpWebSocketUrl({ protocol: "http:", host: "example.test" }, { width: 1600, height: 900 })).toBe("ws://example.test/rdp?width=1600&height=900");
    const tunnel = createRdpTunnel(Guacamole, url);
    const instruction = vi.fn(); tunnel.oninstruction = instruction;
    tunnel.connect("short-lived-ticket");
    const socket = Socket.current;
    expect(socket.url).not.toContain("ticket");
    expect(socket.protocol).toBe("guacamole");
    socket.onopen?.();
    expect(socket.send).toHaveBeenCalledExactlyOnceWith("short-lived-ticket");
    tunnel.sendMessage("key", 65, 1);
    expect(socket.send).toHaveBeenCalledTimes(1);
    socket.onmessage?.({ data: "0.,2.id;4.sync,1.1;" });
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.OPEN);
    expect(instruction).toHaveBeenCalledWith("sync", ["1"]);
    tunnel.sendMessage("key", 65, 1);
    expect(socket.send).toHaveBeenLastCalledWith("3.key,2.65,1.1;");
    tunnel.disconnect();
    expect(socket.close).toHaveBeenCalled();
    expect(socket.onmessage).toBeNull();
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.CLOSED);
  });
  it("times out a bridge that never completes its handshake", () => {
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
    tunnel.onerror = vi.fn(); tunnel.connect("ticket");
    vi.advanceTimersByTime(34_999);
    expect(tunnel.onerror).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tunnel.onerror).toHaveBeenCalled();
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.CLOSED);
  });
  it("keeps the handshake UUID and does not clobber it with ping echoes", () => {
    vi.stubGlobal("WebSocket", Socket);
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
    const instruction = vi.fn(); tunnel.oninstruction = instruction;
    tunnel.connect("ticket");
    const socket = Socket.current;
    socket.onopen?.();
    socket.onmessage?.({ data: "0.,4.uuid;" });
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.OPEN);
    expect(tunnel.uuid).toBe("uuid");
    socket.onmessage?.({ data: "0.,4.ping,13.1696000000000;" });
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.OPEN);
    expect(tunnel.uuid).toBe("uuid");
    // Ping echoes still reach the Guacamole client: it reschedules its own
    // keep-alive on network activity.
    expect(instruction).toHaveBeenCalledWith("", ["ping", "1696000000000"]);
    socket.onmessage?.({ data: "4.sync,1.1;" });
    expect(instruction).toHaveBeenCalledWith("sync", ["1"]);
    tunnel.disconnect();
  });
  it("gives the bridge another window after the page itself was frozen, instead of dropping the desktop", () => {
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const latency = vi.fn();
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp", latency);
    tunnel.onerror = vi.fn(); tunnel.connect("ticket");
    const socket = Socket.current;
    socket.onopen?.();
    socket.onmessage?.({ data: "0.,4.uuid;" });
    const beforeFreeze = String(Date.now());
    // Frozen for three minutes (a hidden tab Chrome froze): the clock moves
    // on, the timers wait and then fire late.
    vi.setSystemTime(Date.now() + 180_000);
    vi.advanceTimersByTime(30_000);
    expect(tunnel.onerror).not.toHaveBeenCalled();
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.OPEN);
    // What the gateway sent meanwhile arrives: the echo of a ping from before
    // the freeze is no latency figure; one from after it is.
    socket.onmessage?.({ data: `0.,4.ping,${beforeFreeze.length}.${beforeFreeze};4.sync,1.1;` });
    expect(latency).not.toHaveBeenCalled();
    const fresh = String(Date.now() - 5_000);
    socket.onmessage?.({ data: `0.,4.ping,${fresh.length}.${fresh};` });
    expect(latency).toHaveBeenCalledExactlyOnceWith(5_000);
    // A bridge that then stays silent, on time, is still dropped.
    vi.advanceTimersByTime(29_999);
    expect(tunnel.onerror).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tunnel.onerror).toHaveBeenCalled();
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.CLOSED);
  });
  it("holds frame answers while the tab is hidden and sends the latest when it is shown", () => {
    // Unanswered frames stop the gateway after 1.5 s: a hidden desktop then
    // neither decodes images in the background (which gets the tab frozen)
    // nor takes the downlink from the one on screen.
    vi.stubGlobal("WebSocket", Socket);
    let visibility: DocumentVisibilityState = "visible";
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    try {
      const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
      tunnel.connect("ticket");
      const socket = Socket.current;
      socket.onopen?.();
      socket.onmessage?.({ data: "0.,4.uuid;" });
      tunnel.sendMessage("sync", 100);
      expect(socket.send).toHaveBeenLastCalledWith("4.sync,3.100;");
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      socket.send.mockClear();
      tunnel.sendMessage("sync", 200);
      tunnel.sendMessage("sync", 300);
      // Input and keep-alives still go out; only the answers wait.
      tunnel.sendMessage("nop");
      expect(socket.send.mock.calls).toEqual([["3.nop;"]]);
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(socket.send).toHaveBeenLastCalledWith("4.sync,3.300;");
      expect(socket.send).toHaveBeenCalledTimes(2);
      tunnel.sendMessage("sync", 400);
      expect(socket.send).toHaveBeenLastCalledWith("4.sync,3.400;");
      tunnel.disconnect();
      // A closed tunnel no longer listens.
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(socket.send).toHaveBeenCalledTimes(3);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
      if (descriptor && !Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState")) Object.defineProperty(Document.prototype, "visibilityState", descriptor);
    }
  });
  it("pings the bridge as the tunnel opens and every 5s after", () => {
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
    tunnel.connect("ticket");
    const socket = Socket.current;
    socket.onopen?.();
    socket.onmessage?.({ data: "0.,4.uuid;" });
    const pings = () => socket.send.mock.calls.filter(call => /^0\.,4\.ping,\d+\.\d+;$/.test(String(call[0])));
    expect(pings()).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    expect(pings()).toHaveLength(2);
    vi.advanceTimersByTime(5_000);
    expect(pings()).toHaveLength(3);
    tunnel.disconnect();
    vi.advanceTimersByTime(10_000);
    expect(pings()).toHaveLength(3);
  });
  it("reports the round trip of its own pings, not the bridge's", () => {
    // A latency figure tells a slow network path from a slow desktop.
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const latencies: number[] = [];
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp", ms => latencies.push(ms));
    tunnel.connect("ticket");
    const socket = Socket.current;
    socket.onopen?.();
    socket.onmessage?.({ data: "0.,4.uuid;" });
    const sent = String(socket.send.mock.calls.at(-1)![0]);
    // The bridge's own keep-alive carries its clock's time: not an echo.
    socket.onmessage?.({ data: "0.,4.ping,13.1000000000000;" });
    expect(latencies).toEqual([]);
    vi.advanceTimersByTime(80);
    socket.onmessage?.({ data: sent });
    expect(latencies).toEqual([80]);
    // An echo counts once.
    socket.onmessage?.({ data: sent });
    expect(latencies).toEqual([80]);
  });
  it("fails a bridge that goes silent after the session opened", () => {
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
    tunnel.onerror = vi.fn();
    tunnel.connect("ticket");
    const socket = Socket.current;
    socket.onopen?.();
    socket.onmessage?.({ data: "0.,4.uuid;" });
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.OPEN);
    vi.advanceTimersByTime(29_999);
    expect(tunnel.onerror).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tunnel.onerror).toHaveBeenCalled();
    expect(tunnel.state).toBe(Guacamole.Tunnel.State.CLOSED);
  });
  it("maps errors to safe translation keys, and shows the API's own sentence only for refusals it words", async () => {
    expect(rdpTicketError(401)).toBe("rdp.error.session");
    expect(rdpTicketError(403)).toBe("rdp.error.denied");
    expect(rdpTicketError(429)).toBe("rdp.error.rate");
    expect(rdpTicketError(503)).toBe("rdp.error.gatewayDown");
    expect(rdpTicketError(500)).toBe("rdp.error.connection");
    const body = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status });
    // A refusal the API words in the page's language ("not enabled on this node") is shown as it is…
    await expect(rdpTicketRefusal(body(422, { code: "BUSINESS_RULE_FAILED", message: "此服务器未启用 RDP", error: "此服务器未启用 RDP" })))
      .resolves.toEqual({ key: "rdp.error.connection", detail: "此服务器未启用 RDP" });
    await expect(rdpTicketRefusal(body(503, { error: "gateway down" }))).resolves.toEqual({ key: "rdp.error.gatewayDown", detail: "gateway down" });
    // …a 401/403/429 keeps its own key: its body is a bare default, never product copy.
    await expect(rdpTicketRefusal(body(403, { message: "Access forbidden" }))).resolves.toEqual({ key: "rdp.error.denied", detail: null });
    await expect(rdpTicketRefusal(body(403, { reason: "GATEWAY_ORIGIN_NOT_CONFIGURED", message: "Check SSH_WS_ALLOWED_ORIGINS" })))
      .resolves.toEqual({ key: "rdp.error.denied", detail: "Check SSH_WS_ALLOWED_ORIGINS" });
    await expect(rdpTicketRefusal(new Response("not json", { status: 404 }))).resolves.toEqual({ key: "rdp.error.denied", detail: null });
  });
  it("reports a bridge that went silent as a timeout, not as a failed connection", () => {
    vi.useFakeTimers(); vi.stubGlobal("WebSocket", Socket);
    const tunnel = createRdpTunnel(Guacamole, "ws://localhost/rdp");
    const onerror = vi.fn();
    tunnel.onerror = onerror; tunnel.connect("ticket");
    vi.advanceTimersByTime(35_000);
    expect(onerror.mock.calls[0]![0].code).toBe(0x0202);
  });
});
