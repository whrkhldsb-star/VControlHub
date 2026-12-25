import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { peakConnections } from "../connection-budget";

beforeEach(() => {
  for (const name of ["DB_POOL_SIZE", "DB_CONNECTION_LIMIT", "REDIS_URL"]) vi.stubEnv(name, "");
  vi.stubEnv("DATABASE_URL", "postgresql://user@127.0.0.1:5432/hub");
});
afterEach(() => { vi.unstubAllEnvs(); });

it("fits an installation with default settings into PostgreSQL's default of 97 ordinary connections", () => {
  // Web 10 + 10 + 10 and a listener, worker 10 + 10 + 10, gateway 5 + 5 and two listeners.
  expect(peakConnections()).toBe(73);
});

it.each([
  ["Redis carries the notifications", { REDIS_URL: "redis://127.0.0.1" }, 71],
  ["the owner sets one size for every process", { DB_POOL_SIZE: "8" }, 67],
  ["only Prisma is limited", { DB_CONNECTION_LIMIT: "3" }, 57],
  ["DATABASE_URL limits Prisma", { DATABASE_URL: "postgresql://user@127.0.0.1:5432/hub?connection_limit=2" }, 54],
])("counts what is opened when %s", (_case, env, expected) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  expect(peakConnections()).toBe(expected);
});
