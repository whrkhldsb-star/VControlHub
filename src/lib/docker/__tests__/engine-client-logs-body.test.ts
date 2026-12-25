import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: { server: { findUnique: vi.fn() } } }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(async () => ({ host: "h", port: 22, username: "root" })), execRemoteCommand: vi.fn() }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
const { httpRequestMock } = vi.hoisted(() => ({ httpRequestMock: vi.fn() }));
vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, default: { ...actual, request: httpRequestMock }, request: httpRequestMock };
});

import { demuxDockerLogs, requestDockerEngine, requestRemoteDockerEngine } from "../engine-client";
import { prisma } from "@/lib/db";
import { execRemoteCommand } from "@/lib/ssh/client";

/** Docker's multiplexed log format: [stream, 0, 0, 0, uint32 length] + payload per chunk. */
function frame(stream: 1 | 2, text: string) {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}
const framed = Buffer.concat([frame(1, "listening on :80\n"), frame(2, "warning: 服务慢\n"), frame(1, "x".repeat(300) + "\n")]);
const clean = "listening on :80\nwarning: 服务慢\n" + "x".repeat(300) + "\n";

beforeEach(() => {
  vi.mocked(prisma.server.findUnique).mockResolvedValue({ id: "srv", name: "vps", enabled: true, sshKey: null } as never);
});

describe("container logs", () => {
  it("handles empty frames, UTF-8 split between frames, and a partial trailing header", () => {
    const oneByte = (byte: number) => Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, 1]), Buffer.from([byte])]);
    const input = Buffer.concat([Buffer.alloc(8 * 256), ...Array.from(Buffer.from("慢"), oneByte), Buffer.from("end")]);
    expect(demuxDockerLogs(input)).toBe("慢end");
    const mixed = Buffer.concat([frame(1, "ok"), Buffer.from("raw after frame")]);
    expect(demuxDockerLogs(mixed)).toBe(mixed.toString());
  });
  it("strips the frame headers of a non-TTY container's log stream", () => {
    expect(demuxDockerLogs(framed)).toBe(clean);
  });

  it("[F1] masks a secret in a container's log as a service's log is masked, from the hub's socket and from a server", async () => {
    const secret = Buffer.concat([frame(1, "boot token=sk-live-abcdefghijklmnop0123456789\n"), frame(2, "ready\n")]);
    vi.mocked(execRemoteCommand).mockResolvedValueOnce({ stdout: `${secret.toString("base64")}\n200`, stderr: "", exitCode: 0 });
    const remote = await requestRemoteDockerEngine("srv", "/containers/web/logs?stdout=true&stderr=true&tail=100", { unavailableData: {}, loggerScope: "t", decode: "docker-logs" });
    expect(remote.data).toBe("boot token=[REDACTED_TOKEN]\nready\n");

    const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), write: vi.fn(), end: vi.fn() });
    const response = Object.assign(new EventEmitter(), { statusCode: 200, complete: true });
    httpRequestMock.mockImplementationOnce((_options: unknown, cb: (res: typeof response) => void) => {
      queueMicrotask(() => { cb(response); response.emit("data", secret); response.emit("end"); });
      return request;
    });
    const local = await requestDockerEngine("/containers/web/logs?stdout=true&stderr=true&tail=100", { unavailableData: {}, loggerScope: "t", decode: "docker-logs" });
    expect(local.data).toBe("boot token=[REDACTED_TOKEN]\nready\n");
  });

  it("leaves a TTY container's raw stream as it is", () => {
    expect(demuxDockerLogs(Buffer.from("plain tty output\n"))).toBe("plain tty output\n");
  });

  it("returns clean text from the hub host's Docker socket", async () => {
    const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), write: vi.fn(), end: vi.fn() });
    const response = Object.assign(new EventEmitter(), { statusCode: 200, complete: true });
    httpRequestMock.mockImplementationOnce((_options: unknown, cb: (res: typeof response) => void) => {
      queueMicrotask(() => {
        cb(response);
        response.emit("data", framed);
        response.emit("end");
      });
      return request;
    });
    const result = await requestDockerEngine("/containers/web/logs?stdout=true&stderr=true&tail=100", { unavailableData: {}, loggerScope: "t", decode: "docker-logs" });
    expect(result.data).toBe(clean);
  });

  it("carries a remote server's binary log frames intact and returns clean text", async () => {
    // SSH output is decoded as UTF-8, which mangled the frame headers: the
    // remote side hands the bytes over base64-encoded instead.
    vi.mocked(execRemoteCommand).mockResolvedValueOnce({ stdout: `${framed.toString("base64")}\n200`, stderr: "", exitCode: 0 });
    const result = await requestRemoteDockerEngine("srv", "/containers/web/logs?stdout=true&stderr=true&tail=100", { unavailableData: {}, loggerScope: "t", decode: "docker-logs" });
    expect(result).toMatchObject({ ok: true, status: 200, data: clean });
    expect(vi.mocked(execRemoteCommand).mock.calls[0]![0].command).toContain("base64");
  });

  it.skipIf(process.platform === "win32")("preserves the HTTP status when curl cannot reach the remote log socket", async () => {
    vi.mocked(execRemoteCommand).mockImplementationOnce(async ({ command }) => {
      const result = spawnSync("sh", ["-c", 'curl() { printf 000; return 7; }\n' + command], { encoding: "utf8" });
      expect(result.status).toBe(7);
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 7 };
    });
    const result = await requestRemoteDockerEngine("srv", "/containers/web/logs", {
      unavailableData: "", loggerScope: "t", decode: "docker-logs",
    });
    expect(result).toMatchObject({ ok: true, dockerAvailable: false });
  });
});

describe("remote Docker request bodies", () => {
  it("declares JSON, which Docker requires for volume and network create", async () => {
    // curl -d defaults to form encoding: dockerd answered 400 "unsupported
    // Content-Type header (application/x-www-form-urlencoded)".
    vi.mocked(execRemoteCommand).mockResolvedValueOnce({ stdout: '{"Name":"cache"}\n201', stderr: "", exitCode: 0 });
    await requestRemoteDockerEngine("srv", "/volumes/create", { method: "POST", body: JSON.stringify({ Name: "cache", Driver: "local" }), unavailableData: {}, loggerScope: "t" });
    expect(vi.mocked(execRemoteCommand).mock.calls.at(-1)![0].command).toContain("-H 'Content-Type: application/json' -d '");
  });
});
