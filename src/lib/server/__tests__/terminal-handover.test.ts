import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { closeTerminalRegistry, registerTerminalSession } from "../terminal-handover";

vi.mock("@/lib/config/env", () => ({ config: { db: { url: "postgresql://localhost/terminal_test" } } }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/ssh/lifecycle-lock", () => ({ withServerInUse: (_: string, work: () => unknown) => work() }));
vi.mock("pg", () => ({ Client: class { constructor() { return open(); } } }));

const open = vi.fn();
function connection() {
  const client = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {}),
    query: vi.fn(async (_sql: string) => {}),
    end: vi.fn(async () => { client.emit("end"); }),
  });
  open.mockReturnValueOnce(client);
  return client;
}

afterEach(closeTerminalRegistry);

it("orders registrations and releases on one connection, releasing each session once", async () => {
  const client = connection();
  let busy = false;
  client.query.mockImplementation(async () => {
    expect(busy).toBe(false);
    busy = true;
    await Promise.resolve();
    busy = false;
  });
  // Each registration holds a separate lock even when the transport uses the same callback.
  const close = vi.fn();
  const releases = await Promise.all([1, 2, 3].map(() => registerTerminalSession("same", close)));
  for (const release of releases) {
    release();
    release();
  }
  await registerTerminalSession("next", vi.fn());
  expect(open).toHaveBeenCalledOnce();
  expect(client.query.mock.calls.map(([sql]) => sql.split("(")[0])).toEqual([
    "LISTEN vch_terminal_handover",
    ...Array(3).fill("SELECT pg_advisory_lock_shared"),
    ...Array(3).fill("SELECT pg_advisory_unlock_shared"),
    "SELECT pg_advisory_lock_shared",
  ]);
});

it("recovers from a refused lock but ends the connection if an unlock fails", async () => {
  const client = connection();
  const close = vi.fn();
  await registerTerminalSession("live", close);
  client.query.mockRejectedValueOnce(Object.assign(new Error("lock refused"), { code: "55P03" }));
  await expect(registerTerminalSession("refused", vi.fn())).rejects.toThrow("lock refused");
  const release = await registerTerminalSession("another", vi.fn());
  client.query.mockRejectedValueOnce(new Error("unlock failed"));
  release();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(client.end).toHaveBeenCalledOnce();
});

it("retires an uncertain connection before running queued work, even when its end event is delayed", async () => {
  const old = connection();
  const close = vi.fn();
  await registerTerminalSession("throwing", () => { throw new Error("transport already closed"); });
  await registerTerminalSession("live", close);
  old.end.mockResolvedValueOnce(undefined);
  old.query.mockRejectedValueOnce(new Error("Query read timeout"));
  const results = await Promise.allSettled([
    registerTerminalSession("uncertain", vi.fn()), registerTerminalSession("queued", vi.fn()),
  ]);
  expect(results).toMatchObject([
    { status: "rejected", reason: { message: "Query read timeout" } },
    { status: "rejected", reason: { message: "Terminal registry disconnected" } },
  ]);
  expect(old.query).toHaveBeenCalledTimes(4);
  expect(old.end).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();

  const fresh = connection();
  const freshClose = vi.fn();
  await registerTerminalSession("fresh", freshClose);
  old.emit("end");
  expect(freshClose).not.toHaveBeenCalled();
  await closeTerminalRegistry();
  expect(fresh.end).toHaveBeenCalledOnce();
});

it("discards queued registrations after disconnect and reconnects independently", async () => {
  const old = connection();
  const closed = vi.fn();
  const release = await registerTerminalSession("live", closed);
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  old.query.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const registrations = Promise.allSettled([registerTerminalSession("first", vi.fn()), registerTerminalSession("second", vi.fn())]);
  await started.promise;
  old.emit("error", new Error("lost"));
  expect(closed).toHaveBeenCalledOnce();
  release();

  const fresh = connection();
  const newClose = vi.fn();
  await registerTerminalSession("fresh", newClose);
  pending.resolve();
  expect((await registrations).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(old.query).toHaveBeenCalledTimes(3);
  old.emit("end");
  await closeTerminalRegistry();
  expect(fresh.end).toHaveBeenCalledOnce();
  expect(newClose).toHaveBeenCalledOnce();
});
