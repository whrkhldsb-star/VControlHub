import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ made: [] as Array<{ options: { connectionString: string; max: number }; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }>, ends: vi.fn(async () => {}) }));
vi.mock("pg", () => ({ Pool: class {
  end = vi.fn(() => pg.ends());
  on = vi.fn();
  constructor(readonly options: { connectionString: string; max: number }) { pg.made.push(this); }
} }));

const { closeLockPools, lockPool } = await import("../lock-pools");

beforeEach(() => {
  pg.made.length = 0;
  pg.ends.mockImplementation(async () => {});
  vi.stubEnv("DATABASE_URL", "postgresql://user@127.0.0.1:5432/hub?pool_max=30&connection_limit=30&pool_idle_timeout=1&application_name=hub");
  vi.stubEnv("DB_POOL_SIZE", "");
});
afterEach(async () => {
  await closeLockPools();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("has one bounded pool for each kind of lock, however often it is asked for", () => {
  expect(lockPool("advisory")).toBe(lockPool("advisory"));
  expect(lockPool("storage")).toBe(lockPool("storage"));
  expect(pg.made.map(({ options }) => options.max)).toEqual([10, 10]);
});

it.each([["1", 4, 2], ["8", 8, 8], ["50", 12, 10]])("follows a DB_POOL_SIZE of %s within its own bounds", (size, advisory, storage) => {
  vi.stubEnv("DB_POOL_SIZE", size);
  lockPool("advisory");
  lockPool("storage");
  expect(pg.made.map(({ options }) => options.max)).toEqual([advisory, storage]);
});

it("does not send Prisma's pool options to PostgreSQL", () => {
  lockPool("storage");
  expect(pg.made[0]!.options.connectionString).toBe("postgresql://user@127.0.0.1:5432/hub?application_name=hub");
});

it("listens for a connection PostgreSQL drops while nobody holds it", () => {
  lockPool("advisory");
  const [event, listener] = pg.made[0]!.on.mock.calls[0]!;
  expect(event).toBe("error");
  expect(() => listener(new Error("terminating connection due to administrator command"))).not.toThrow();
});

it("closes every pool once when the process ends, and opens nothing for that", async () => {
  await closeLockPools();
  expect(pg.made).toEqual([]);
  lockPool("advisory");
  lockPool("storage");
  await closeLockPools();
  await closeLockPools();
  expect(pg.made.map(({ end }) => end.mock.calls.length)).toEqual([1, 1]);
});

it("does not keep the process waiting for a lock that is not given back", async () => {
  vi.useFakeTimers();
  pg.ends.mockImplementation(() => new Promise(() => {}));
  lockPool("storage");
  let closed = false;
  const closing = closeLockPools().then(() => { closed = true; });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(closed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await closing;
});
