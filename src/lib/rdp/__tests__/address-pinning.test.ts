// @vitest-environment node
/**
 * FR1-P2-1 — a platform node registered by host name was checked by what its name resolved to, and guacd was then
 * handed the name: it resolved it again a moment later, and that second answer (the hub itself, a metadata
 * address) was never checked. The gateway is now sent to the one address the claim of the ticket checked.
 */
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { instruction } from "@/lib/rdp/protocol";
import { guacdHandshake } from "@/test/helpers/guacd";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(), consume: vi.fn(), revalidate: vi.fn(), tunnel: vi.fn(), webSocketServer: vi.fn(),
  audit: vi.fn(async () => undefined),
}));
vi.mock("ws", () => ({
  WebSocket: { OPEN: 1 },
  WebSocketServer: class { constructor() { return mocks.webSocketServer(); } },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("node:net", async (original) => ({ ...(await original<typeof import("node:net")>()), createConnection: () => mocks.tunnel() }));
vi.mock("@/lib/auth/session", () => ({ getSessionCookieName: () => "session", verifySessionToken: mocks.verify, sessionTokenExpiresAt: () => Date.now() + 3_600_000 }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: () => true }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.audit }));
vi.mock("@/lib/crypto/service", () => ({ decrypt: () => "isolated-password" }));
vi.mock("@/lib/rdp/certificate", () => ({ rdpCertificateOptions: () => ({ "ignore-cert": "true" }) }));
vi.mock("@/lib/rdp/tickets", () => ({
  checkGuacd: async () => undefined, consumeRdpTicket: mocks.consume, getRdpServer: mocks.revalidate,
  guacdPort: () => 4822, rdpEndpointHash: () => "endpoint", rdpOriginAllowed: () => true,
}));
vi.mock("@/lib/runtime-settings/service", () => ({ getRdpSessionRuntimeConfig: async () => ({ idleTimeoutMs: 0, maxSessionMs: 0 }) }));
vi.mock("@/lib/rdp/features", () => ({ rdpAudioEnabled: () => false, rdpClipboardEnabled: () => false, rdpImageMimetypes: async () => ["image/png"], RDP_AUDIO_MIMETYPES: [] }));

import { setupRdpWebSocket } from "@/lib/rdp/ws";

describe("FR1-P2-1 · guacd connects to the address the ticket claim checked", () => {
  let stop: (() => void) | undefined;
  const node = { id: "win", teamId: "t", port: 3389, username: "Administrator", rdpPassword: "sealed", rdpIgnoreCertificate: true };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.verify.mockResolvedValue({ userId: "u", roles: ["admin"], currentTeamId: "t", mustChangePassword: false });
  });
  afterEach(() => { stop?.(); vi.useRealTimers(); });

  /** One browser connection whose ticket claims `target`, through the ticket frame. */
  async function open(target: Record<string, unknown>) {
    mocks.consume.mockResolvedValue(target);
    mocks.revalidate.mockResolvedValue(target);
    const tunnel = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn(), pause: vi.fn(), resume: vi.fn(), writable: true, connecting: false, destroyed: false });
    mocks.tunnel.mockReturnValue(tunnel);
    const wss = Object.assign(new EventEmitter(), { clients: new Set<unknown>(), close: vi.fn() });
    mocks.webSocketServer.mockReturnValue(wss);
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send: vi.fn(), ping: vi.fn(() => { ws.emit("pong"); }),
      close: vi.fn(() => { if (ws.readyState === 3) return; ws.readyState = 3; ws.emit("close", 1008); }),
      terminate: vi.fn(() => { if (ws.readyState === 3) return; ws.readyState = 3; ws.emit("close", 1006); }),
    });
    wss.clients.add(ws);
    stop = setupRdpWebSocket(new EventEmitter() as Server);
    wss.emit("connection", ws, { headers: { cookie: "session=authenticated", origin: "https://hub.test" } });
    await ws.listeners("message")[0]!(Buffer.from("single-use-ticket"), false);
    return { ws, tunnel };
  }
  const connectInstruction = (tunnel: { write: ReturnType<typeof vi.fn> }) => tunnel.write.mock.calls.map(([data]) => String(data)).find((data) => data.includes("7.connect,"));
  const audits = () => mocks.audit.mock.calls.map((call) => (call as unknown[]).slice(1, 3));

  it("hands guacd the checked address of a named node, never the name", async () => {
    const { ws, tunnel } = await open({ ...node, host: "win.corp.example", resolvedAddress: "10.1.2.3" });
    await guacdHandshake(tunnel, instruction("args", "VERSION_1_5_0", "hostname", "port", "username"));
    expect(ws.close).not.toHaveBeenCalled();
    const connect = connectInstruction(tunnel)!;
    expect(connect).toContain(instruction("connect", "VERSION_1_5_0", "10.1.2.3", "3389", "Administrator"));
    // Nothing guacd is sent names the host: it has nothing left to resolve.
    expect(tunnel.write.mock.calls.map(([data]) => String(data)).join("")).not.toContain("win.corp.example");
    // The audit row of the attempt says which address the name stood for.
    expect(audits()).toContainEqual(["server.rdp.connecting", { serverId: "win", resolvedAddress: "10.1.2.3" }]);
  });

  it("dials a literal as it is written (IPv6 brackets dropped) and records it", async () => {
    const first = await open({ ...node, host: "192.0.2.10" });
    await guacdHandshake(first.tunnel, instruction("args", "hostname", "port"));
    expect(connectInstruction(first.tunnel)).toContain(instruction("connect", "192.0.2.10", "3389"));
    expect(audits()).toContainEqual(["server.rdp.connecting", { serverId: "win", resolvedAddress: "192.0.2.10" }]);
    stop?.();
    const second = await open({ ...node, id: "win6", host: "[fd12::5]" });
    await guacdHandshake(second.tunnel, instruction("args", "hostname"));
    expect(connectInstruction(second.tunnel)).toContain(instruction("connect", "fd12::5"));
  });

  it.each(["win.corp.example", "localhost", "127.1", "0x7f.1", "10.0.0.256", "example.com."])("refuses %s when the claim carries no checked address: guacd never resolves a name", async (host) => {
    const { ws } = await open({ ...node, host });
    // Closed before a tunnel to guacd exists, and before the attempt holds a session slot or an audit row.
    expect(ws.close).toHaveBeenCalled();
    expect(mocks.tunnel).not.toHaveBeenCalled();
    expect(String(ws.send.mock.calls[0]?.[0])).toMatch(/^5\.error,/);
    expect(audits().map(([event]) => event)).not.toContain("server.rdp.connecting");
  });
});
