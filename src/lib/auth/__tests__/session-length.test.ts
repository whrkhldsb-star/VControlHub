// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const findUnique = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { setting: { findUnique } } }));

import { getConfiguredSessionTtlSeconds } from "../session-config";

const DAY = 24 * 60 * 60;

beforeEach(() => {
  vi.stubEnv("AUTH_SESSION_TTL_SECONDS", undefined);
  vi.stubEnv("AUTH_REMEMBER_SESSION_TTL_SECONDS", undefined);
  findUnique.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

it("lasts as long as the settings page says, whatever the environment holds", async () => {
  vi.stubEnv("AUTH_SESSION_TTL_SECONDS", String(7 * DAY));
  findUnique.mockImplementation(async ({ where }: { where: { key: string } }) => ({ value: where.key === "session.timeout" ? "3600" : "7200" }));
  expect(await getConfiguredSessionTtlSeconds()).toBe(3600);
  expect(await getConfiguredSessionTtlSeconds(true)).toBe(7200);
});

it("follows the environment while nothing is saved or readable, inside the limits of the setting", async () => {
  expect(await getConfiguredSessionTtlSeconds()).toBe(DAY);
  expect(await getConfiguredSessionTtlSeconds(true)).toBe(30 * DAY);
  vi.stubEnv("AUTH_SESSION_TTL_SECONDS", String(7 * DAY));
  expect(await getConfiguredSessionTtlSeconds()).toBe(7 * DAY);
  findUnique.mockRejectedValue(new Error("connection lost"));
  expect(await getConfiguredSessionTtlSeconds()).toBe(7 * DAY);
  vi.stubEnv("AUTH_SESSION_TTL_SECONDS", String(365 * DAY));
  expect(await getConfiguredSessionTtlSeconds()).toBe(30 * DAY);
});
