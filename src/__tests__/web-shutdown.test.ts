// @vitest-environment node
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({ handler: vi.fn(), wsClose: vi.fn(), disconnect: vi.fn(), closeLocks: vi.fn(async () => {}), flush: vi.fn(async () => true) }));
const workers = vi.hoisted(() => ({ stopTimers: vi.fn(), stopHeartbeat: vi.fn(async () => {}) }));
vi.mock("@/lib/composition/worker-registry", () => ({
  startAllWorkers: async () => ({ started: ["command-execution"], failed: [] }),
  stopAllWorkers: workers.stopTimers,
}));
vi.mock("@/lib/workers/runtime-heartbeat", () => ({
  startWorkerRuntimeHeartbeat: async () => {},
  stopWorkerRuntimeHeartbeat: workers.stopHeartbeat,
}));
vi.mock("@/lib/command/execution-worker", () => ({ drainCommandExecutionWorker: async () => {} }));
vi.mock("next", () => ({ default: () => ({ prepare: async () => {}, getRequestHandler: () => deps.handler, getUpgradeHandler: vi.fn }) }));
vi.mock("@/lib/ws/notification-ws", () => ({
  setupWebSocketServer: (httpServer: http.Server, options: { onForeignUpgrade: (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => void }) =>
    httpServer.on("upgrade", options.onForeignUpgrade),
  closeWebSocketServer: deps.wsClose,
}));
vi.mock("@/lib/db", () => ({ disconnectInitializedPrisma: deps.disconnect }));
vi.mock("@/lib/db/lock-pools", () => ({ closeLockPools: deps.closeLocks }));
vi.mock("@sentry/node", () => ({ getClient: () => ({}), flush: deps.flush }));

const events = ["uncaughtException", "unhandledRejection", "SIGINT", "SIGTERM"] as const;
let previous: Set<unknown>[];
let server: http.Server;
beforeEach(() => {
  vi.clearAllMocks(); vi.resetModules();
  Reflect.deleteProperty(process, Symbol.for("vcontrolhub.web-drain"));
  previous = events.map(event => new Set(process.listeners(event)));
  vi.stubEnv("SENTRY_DSN", "https://test@example.test/1");
  const listen = http.Server.prototype.listen;
  vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server) {
    return server = listen.call(this, { port: 0, host: "127.0.0.1" });
  });
});
afterEach(async () => {
  for (const [i, event] of events.entries()) for (const listener of process.listeners(event)) {
    if (!previous[i]?.has(listener)) process.removeListener(event, listener);
  }
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  Reflect.deleteProperty(process, Symbol.for("vcontrolhub.web-drain"));
});

async function boot() {
  await import("../server");
  await vi.waitFor(() => expect(server?.listening).toBe(true));
  const terminate = process.listeners("SIGTERM").find(fn => !previous[3]!.has(fn))!;
  const interrupt = process.listeners("SIGINT").find(fn => !previous[2]!.has(fn))!;
  return () => { terminate("SIGTERM"); interrupt("SIGINT"); };
}

describe("custom web server shutdown", () => {
  it.each(["web", "worker"])("drains embedded jobs before database teardown when %s stops first", async first => {
    const terminate = await boot();
    vi.resetModules(); // Next instrumentation and the custom server load separate bundles.
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VITEST", "false");
    vi.stubEnv("VCONTROLHUB_WORKERS_DISABLED", "false");
    const lifecycle = await import("@/lib/composition/worker-startup");
    const { beginJobWork } = await import("@/lib/job/drain");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await lifecycle.startWorkerLifecycle();
    const job = beginJobWork();
    try {
      const closed = once(server, "close");
      if (first === "worker") void lifecycle.stopWorkerLifecycle();
      terminate();
      await closed;
      expect(workers.stopTimers).toHaveBeenCalledOnce();
      expect(workers.stopHeartbeat).not.toHaveBeenCalled();
      expect(deps.disconnect).not.toHaveBeenCalled();
      expect(deps.closeLocks).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      job.finish();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
      expect(workers.stopHeartbeat).toHaveBeenCalledOnce();
      expect(workers.stopHeartbeat).toHaveBeenCalledBefore(deps.disconnect);
      expect(workers.stopHeartbeat).toHaveBeenCalledBefore(deps.closeLocks);
    } finally {
      job.finish();
      await lifecycle.stopWorkerLifecycle();
      lifecycle._resetWorkerLifecycleForTests();
    }
  });

  it("a separately loaded stream releases its slot before DB cleanup and bounded flush, once", async () => {
    const terminate = await boot();
    vi.resetModules(); // route bundle has a different copy of the registry module
    const route = await import("@/lib/runtime/web-drain");
    const removed = vi.fn(); route.onWebDrain(removed)();
    let slots = 0;
    deps.handler.mockImplementation(async (_req: http.IncomingMessage, res: http.ServerResponse) => {
      slots++; res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" }); res.write(": open\n\n");
      route.onWebDrain(() => { slots--; res.end(); });
    });
    const stream = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/stream`);
    expect(slots).toBe(1);
    deps.disconnect.mockImplementationOnce(async () => expect(slots).toBe(0));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const start = performance.now(); terminate();
    expect(await stream.text()).toBe(": open\n\n");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 1_900 });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(deps.wsClose).toHaveBeenCalledOnce(); expect(deps.disconnect).toHaveBeenCalledOnce(); expect(deps.closeLocks).toHaveBeenCalledOnce();
    expect(deps.flush).toHaveBeenCalledExactlyOnceWith(1_000);
    expect(removed).not.toHaveBeenCalled(); expect(route.getWebDrainSignal().aborted).toBe(true);
    const late = vi.fn(); route.onWebDrain(late); expect(late).toHaveBeenCalledOnce();
  });

  it("drains open SSH and RDP forwards so shutdown completes, and refuses later forwards", async () => {
    const terminate = await boot();
    const peers: net.Socket[] = [], clients: net.Socket[] = [];
    const gateway = net.createServer(peer => {
      peers.push(peer);
      peer.once("data", () => peer.write("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
    });
    try {
      gateway.listen(0, "127.0.0.1"); await once(gateway, "listening");
      vi.stubEnv("SSH_WS_PORT", String((gateway.address() as net.AddressInfo).port));
      for (const path of ["/ssh", "/rdp"]) {
        const client = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
        clients.push(client);
        client.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
        expect(String((await once(client, "data"))[0])).toContain("101");
      }
      const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      const closed = Promise.all([...clients, ...peers].map(socket => once(socket, "close")));
      terminate();
      await closed;
      await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 2_000 });
      expect(deps.disconnect).toHaveBeenCalledOnce(); expect(deps.flush).toHaveBeenCalledExactlyOnceWith(1_000);
      const { forwardSshUpgrade } = await import("@/lib/ws/ssh-upgrade-forwarder");
      for (const url of ["/ssh", "/rdp"]) {
        const late = new PassThrough();
        expect(forwardSshUpgrade({ url } as http.IncomingMessage, late, Buffer.alloc(0))).toBe(true);
        expect(late.destroyed).toBe(true);
      }
    } finally {
      for (const socket of [...clients, ...peers]) socket.destroy();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
    }
  });

  it("still bounds a noncooperating handler at the hard deadline", async () => {
    const terminate = await boot();
    deps.handler.mockImplementation(async (_req: http.IncomingMessage, res: http.ServerResponse) => { res.write("pending"); });
    const stream = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/stuck`);
    const force = vi.spyOn(server, "closeAllConnections");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.useFakeTimers(); terminate(); vi.advanceTimersByTime(14_999);
    expect(force).not.toHaveBeenCalled(); expect(deps.disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(force).toHaveBeenCalledOnce(); expect(exit).toHaveBeenCalledWith(0);
    vi.useRealTimers(); await stream.body?.cancel();
  });
});
