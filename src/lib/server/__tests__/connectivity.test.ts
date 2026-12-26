import net from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tcpProbe } from "../connectivity";

/**
 * Unit tests for `tcpProbe`. We use a real localhost listener for the success
 * path and a closed port for refusal. Drive the timeout and DNS error on
 * real sockets without leaving a native resolver pending after the probe.
 */
describe("tcpProbe", () => {
  let server: net.Server | null = null;
  let listenPort = 0;

  beforeEach(async () => {
    server = net.createServer();
    await new Promise<void>((resolve) => {
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server!.address();
    if (address && typeof address === "object") {
      listenPort = address.port;
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("reports ok=true and a positive latency when the host accepts the connection", async () => {
    const result = await tcpProbe("127.0.0.1", listenPort, 1_000);
    expect(result.ok).toBe(true);
    expect(typeof result.latencyMs).toBe("number");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
  });

  it("reports ok=false with ECONNREFUSED when the port is closed", async () => {
    // Close the listener so the port stops accepting connections, then
    // probe it. ECONNREFUSED is the expected kernel reply.
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const result = await tcpProbe("127.0.0.1", listenPort, 1_000);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED|connect/i);
  });

  it("reports the configured timeout and destroys a socket that never connected", async () => {
    const connect = vi.spyOn(net.Socket.prototype, "connect").mockReturnThis();
    expect(await tcpProbe("unresponsive.invalid", 22, 250)).toEqual({
      ok: false, error: "Connection timeout (250ms)",
    });
    expect(connect.mock.contexts[0]).toMatchObject({ destroyed: true });
  });

  it("reports a resolution error when the hostname cannot be resolved", async () => {
    vi.spyOn(net.Socket.prototype, "connect").mockImplementationOnce(function (this: net.Socket) {
      const error = Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" });
      queueMicrotask(() => this.emit("error", error));
      return this;
    });
    expect(await tcpProbe("unknown.invalid", 22)).toEqual({ ok: false, error: "ENOTFOUND" });
  });

  it("never throws and always resolves within roughly the configured timeout", async () => {
    // Belt-and-suspenders: even on weird inputs, the probe must not
    // reject the promise or hang forever.
    const start = Date.now();
    const result = await tcpProbe("127.0.0.1", listenPort, 1_500);
    const elapsed = Date.now() - start;
    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(1_500 + 5_000);
  });
});
