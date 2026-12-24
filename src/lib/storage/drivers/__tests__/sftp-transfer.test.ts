// @vitest-environment node
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createSftpDriver } from "../sftp";
import { SFTP_TRANSFER_IDLE_TIMEOUT_MS } from "@/lib/ssh/sftp-timeout";

const connect = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ssh/client", async () => ({ connectSsh: connect, usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly }));
vi.mock("@/lib/ssh/sftp-credentials", () => ({ resolveStorageSshCredentials: () => ({ password: "test" }) }));
vi.mock("../../remote-containment", () => ({
  resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: "/root/" + path }),
}));

afterEach(() => vi.useRealTimers());

function fixture() {
  const source = new PassThrough();
  const destination = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const channel = {
    end: vi.fn(),
    stat: vi.fn((_path, done) => done(null, { size: 4 })),
    open: vi.fn((_path, _flags, done) => done(null, Buffer.from("handle"))),
    fstat: vi.fn(), close: vi.fn(),
    createReadStream: () => source,
    createWriteStream: () => destination,
    rename: vi.fn((_from, _to, done) => done(null)),
    unlink: vi.fn((_path, done) => done(null)),
  };
  const client = { sftp: vi.fn(done => done(null, channel)), end: vi.fn() };
  connect.mockResolvedValueOnce(client);
  const driver = createSftpDriver({ driver: "SFTP", basePath: "/root", host: null, port: null, username: null, hostKeySha256: null, server: null });
  return { client, channel, driver, source, destination };
}

it("bounds fstat on the opened file handle and closes the dedicated channel", async () => {
  vi.useFakeTimers();
  const { driver, channel, client } = fixture();
  const rejected = expect(driver.stream("file")).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(15_000);
  await rejected;
  expect(channel.fstat).toHaveBeenCalledOnce();
  expect(channel.close).toHaveBeenCalledOnce();
  expect(channel.end).toHaveBeenCalledOnce();
  expect(client.end).toHaveBeenCalledOnce();
});

it.each(["timeout", "abort", "finish"])("resets a copy deadline on progress and cleans up on %s", async outcome => {
  vi.useFakeTimers();
  const { driver, client, channel, source, destination } = fixture();
  const controller = new AbortController();
  if (outcome !== "finish") channel.unlink.mockImplementationOnce(() => undefined);
  const copy = driver.copy("source", "target", false, controller.signal);
  const result = outcome === "finish" ? expect(copy).resolves.toEqual({ size: 4 }) : expect(copy).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(100_000);
  source.write("da");
  await vi.advanceTimersByTimeAsync(100_000);
  expect(client.end).not.toHaveBeenCalled();
  if (outcome === "finish") source.end("ta");
  if (outcome === "abort") controller.abort();
  if (outcome === "timeout") await vi.advanceTimersByTimeAsync(SFTP_TRANSFER_IDLE_TIMEOUT_MS - 100_000);
  await result;
  expect(channel.rename).toHaveBeenCalledTimes(outcome === "finish" ? 1 : 0);
  expect(channel.unlink).toHaveBeenCalledTimes(outcome === "finish" ? 0 : 1);
  expect(source.destroyed).toBe(true);
  expect(destination.destroyed).toBe(true);
  expect(channel.end).toHaveBeenCalledOnce();
  expect(client.end).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
