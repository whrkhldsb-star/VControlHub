// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ dns: vi.fn(), outbound: vi.fn(), rpc: vi.fn() }));
vi.mock("node:dns/promises", async original => ({ ...await original<typeof import("node:dns/promises")>(), lookup: io.dns }));
vi.mock("undici", async original => ({ ...await original<typeof import("undici")>(), request: io.outbound }));
vi.mock("@/lib/aria2/provider-http", async original => ({
  ...await original<typeof import("@/lib/aria2/provider-http")>(), postAria2Rpc: io.rpc,
}));
import { prepareTrackerEgress } from "../tracker-egress";

beforeEach(() => {
  vi.stubEnv("ARIA2_RPC_HOST", "127.0.0.1");
  vi.stubEnv("ARIA2_RPC_SECRET", "tracker-fixture-rpc-secret");
});
afterEach(() => { vi.unstubAllEnvs(); });

const uri = (trackers: string[]) => "magnet:?xt=urn:btih:" + "1".repeat(40) + trackers.map(tr => "&tr=" + encodeURIComponent(tr)).join("");
function emptyTrackerReply() {
  return {
    statusCode: 200,
    body: Object.assign((async function* () { yield Buffer.from("d8:intervali600e5:peers0:e"); })(), { on() {} }),
  };
}

it("pins UDP announces and rechecks DNS at HTTP announce time", async () => {
  io.dns.mockResolvedValueOnce([{ address: "93.184.216.34" }]).mockResolvedValueOnce([{ address: "10.1.2.3" }]);
  const policy = await prepareTrackerEgress([uri(["udp://announce.example.org:80/a", "http://tracker.example.org/a"])]);
  try {
    expect(policy.uris[0]).not.toContain("tr=");
    const trackers = policy.options["bt-tracker"].split(",");
    expect(trackers[0]).toBe("udp://93.184.216.34:80/a");
    expect((await fetch(trackers[1]! + "?event=started")).status).toBe(502);
    expect(io.outbound).not.toHaveBeenCalled();
    expect(policy.options["bt-exclude-tracker"]).toBe("*");
  } finally { policy.close(); }
});

const gid = "1234567890abcdef";

it("rebinds each original callback to the same checked tracker in magnet order", async () => {
  const sources = [uri([
    "https://first.example.org/one?key=original", "udp://93.184.216.34:80/announce", "http://second.example.org/two",
  ])];
  const initial = await prepareTrackerEgress(sources);
  expect(io.rpc).not.toHaveBeenCalled();
  initial.close();
  io.rpc.mockResolvedValue(initial.options);
  io.dns.mockResolvedValue([{ address: "93.184.216.34" }]);
  io.outbound.mockImplementation(emptyTrackerReply);
  const restored = await prepareTrackerEgress(sources, undefined, gid);
  try {
    expect(io.rpc).toHaveBeenCalledWith(expect.objectContaining({ method: "aria2.getOption", params: [gid] }));
    expect(restored.options).toEqual(initial.options);
    const [, first, second] = initial.options["bt-tracker"].split(",");
    expect((await fetch(second! + "?event=started")).status).toBe(200);
    expect((await fetch(first! + "?event=completed")).status).toBe(200);
    expect(io.outbound.mock.calls.map(([url]) => url.href)).toEqual([
      "http://second.example.org/two?event=started", "https://first.example.org/one?key=original&event=completed",
    ]);
    io.dns.mockResolvedValueOnce([{ address: "192.168.1.1" }]);
    expect((await fetch(first! + "?event=stopped")).status).toBe(502);
    expect(io.outbound).toHaveBeenCalledTimes(2);
  } finally { restored.close(); }
});

it("surfaces a callback still owned by a retiring worker and leaves it working", async () => {
  const sources = [uri(["http://tracker.example.org/announce"])];
  const owner = await prepareTrackerEgress(sources);
  try {
    io.rpc.mockResolvedValue(owner.options);
    io.dns.mockResolvedValue([{ address: "93.184.216.34" }]);
    io.outbound.mockImplementation(emptyTrackerReply);
    await expect(prepareTrackerEgress(sources, undefined, gid)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect((await fetch(owner.options["bt-tracker"])).status).toBe(200);
    expect(io.rpc).toHaveBeenCalledOnce();
  } finally { owner.close(); }
});

it("keeps the old callback untouched if reading its option fails", async () => {
  io.rpc.mockRejectedValueOnce(new Error("RPC unreachable"));
  await expect(prepareTrackerEgress([uri(["https://tracker.example.org"])], undefined, gid)).rejects.toMatchObject({ code: "EAGAIN" });
  expect(io.rpc).toHaveBeenCalledOnce();
});

it("does not read an old tracker's options for DHT or UDP-only downloads", async () => {
  const dht = await prepareTrackerEgress([uri([])], undefined, gid);
  const udp = await prepareTrackerEgress([uri(["udp://93.184.216.34:80/announce"])], undefined, gid);
  try {
    expect(dht.options["bt-tracker"]).toBe("");
    expect(udp.options["bt-tracker"]).toBe("udp://93.184.216.34:80/announce");
    expect(io.rpc).not.toHaveBeenCalled();
  } finally { dht.close(); udp.close(); }
});

const firstId = "8efa7c94-29f8-4b77-98a6-51863d87b19f";
const secondId = "137b42d9-6947-4110-a830-74ce3e5db4d3";
const callback = "http://127.0.0.1:53125/" + firstId;
it.each([
  ["missing option", {}],
  ["missing egress policy", { "bt-tracker": callback }],
  ["a different interface", { "bt-tracker": callback.replace("127.0.0.1", "127.0.0.2"), "bt-exclude-tracker": "*" }],
  ["a service port", { "bt-tracker": callback.replace("53125", "6800"), "bt-exclude-tracker": "*" }],
  ["an alias path", { "bt-tracker": callback.replace(firstId, "../" + firstId), "bt-exclude-tracker": "*" }],
  ["an invalid UUID", { "bt-tracker": callback.replace("-4b77-", "-5b77-"), "bt-exclude-tracker": "*" }],
  ["a query", { "bt-tracker": callback + "?redirect=1", "bt-exclude-tracker": "*" }],
  ["a different tracker count", { "bt-tracker": callback + "," + callback.replace(firstId, secondId), "bt-exclude-tracker": "*" }],
])("uses a fresh local endpoint for a legacy or untrusted option with %s", async (_description, options) => {
  io.rpc.mockResolvedValue(options);
  const policy = await prepareTrackerEgress([uri(["https://tracker.example.org/announce"])], undefined, gid);
  try {
    const endpoint = new URL(policy.options["bt-tracker"]);
    expect(endpoint.hostname).toBe("127.0.0.1");
    expect(endpoint.pathname).not.toContain(firstId);
    expect(endpoint.search).toBe("");
    expect((await fetch(new URL("/" + firstId, endpoint))).status).toBe(404);
    expect(io.outbound).not.toHaveBeenCalled();
  } finally { policy.close(); }
});

it.each([
  ["duplicate route", callback],
  ["different port", callback.replace("53125", "53126").replace(firstId, secondId)],
])("never partially reuses a callback set with a %s", async (_description, other) => {
  io.rpc.mockResolvedValue({ "bt-tracker": callback + "," + other, "bt-exclude-tracker": "*" });
  const policy = await prepareTrackerEgress([uri(["http://one.example.org", "https://two.example.org"])], undefined, gid);
  try {
    const list = policy.options["bt-tracker"].split(",");
    expect(list).toHaveLength(2);
    expect(new Set(list.map(address => new URL(address).port)).size).toBe(1);
    expect(new Set(list).size).toBe(2);
    expect(policy.options["bt-tracker"]).not.toContain(firstId);
    expect(policy.options["bt-tracker"]).not.toContain(secondId);
  } finally { policy.close(); }
});

it.skipIf(process.platform !== "linux")("accepts callbacks only from the configured external RPC peer", async () => {
  // Two loopback addresses exercise separate transport peers without any network egress.
  const rpcHost = "127.0.0.2";
  const rpc = createServer();
  rpc.listen(0, rpcHost);
  await once(rpc, "listening");
  try {
    const policy = await prepareTrackerEgress([uri(["https://tracker.example.org/announce"])], {
      rpcHost, rpcPort: (rpc.address() as AddressInfo).port,
    });
    try {
      io.outbound.mockClear().mockImplementation(emptyTrackerReply);
      io.dns.mockResolvedValue([{ address: "93.184.216.34" }]);
      const callback = policy.options["bt-tracker"];
      expect((await fetch(callback)).status).toBe(404);
      expect(io.outbound).not.toHaveBeenCalled();
      const status = await new Promise<number | undefined>((resolve, reject) => {
        get(callback, { localAddress: rpcHost }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
      });
      expect(status).toBe(200);
      expect(io.outbound).toHaveBeenCalledOnce();
    } finally { policy.close(); }
  } finally { rpc.close(); rpc.closeAllConnections(); }
});

const hasAria2 = process.platform === "linux" && spawnSync("aria2c", ["-v"], { stdio: "ignore" }).status === 0;
it.skipIf(!hasAria2)("aria2 uses only the approved tracker when a magnet loads torrent metadata", async () => {
  // Both tracker endpoints and the daemon are local fixtures. The outbound HTTP adapter returns an empty peer list.
  const hidden = vi.fn();
  const server = createServer((_req, res) => { hidden(); res.end("d8:intervali600e5:peers0:e"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const tracker = "http://127.0.0.1:" + port + "/metadata";
  const info = Buffer.concat([Buffer.from("d6:lengthi1e4:name7:fixture12:piece lengthi16384e6:pieces20:"), Buffer.alloc(20), Buffer.from("e")]);
  const hash = createHash("sha1").update(info).digest("hex");
  const torrent = Buffer.concat([Buffer.from(`d8:announce${tracker.length}:${tracker}4:info`), info, Buffer.from("e")]);
  const directory = await mkdtemp(join(tmpdir(), "tracker-egress-"));
  const policy = await prepareTrackerEgress([uri(["http://tracker.example.org/announce"]).replace("1".repeat(40), hash)]);
  io.dns.mockResolvedValue([{ address: "93.184.216.34" }]);
  io.outbound.mockClear().mockImplementation(emptyTrackerReply);
  try {
    await writeFile(join(directory, hash + ".torrent"), torrent);
    const child = spawn("aria2c", ["--no-conf", "--interface=lo", "--enable-dht=false", "--enable-dht6=false",
      "--enable-peer-exchange=false", "--bt-enable-lpd=false", "--bt-load-saved-metadata=true", "--dir=" + directory,
      "--bt-exclude-tracker=" + policy.options["bt-exclude-tracker"], "--bt-tracker=" + policy.options["bt-tracker"], policy.uris[0]!], { stdio: "ignore" });
    const closed = once(child, "close");
    try {
      await vi.waitFor(() => expect(io.outbound).toHaveBeenCalled(), { timeout: 6000 });
      expect(new URL(io.outbound.mock.calls[0]![0]).hostname).toBe("tracker.example.org");
      expect(hidden).not.toHaveBeenCalled();
    } finally { child.kill("SIGKILL"); await closed; }
  } finally { policy.close(); server.close(); server.closeAllConnections(); await rm(directory, { recursive: true, force: true }); }
});
