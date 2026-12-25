import { beforeEach, describe, expect, it, vi } from "vitest";

const executeRaw = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { $executeRaw: executeRaw } }));

import { noteSessionUse, type SessionUse } from "../session-use";

const use = (sid: string): SessionUse => ({ sid, userId: "u1", signedInAt: 0, expiresAt: 9_999_999_999_999, epoch: 1, ip: "198.51.100.1", userAgent: "UA" });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("noting that a signed-in device was used", () => {
  beforeEach(() => executeRaw.mockReset());

  it("writes once per interval", async () => {
    executeRaw.mockResolvedValue(1);
    noteSessionUse(use("sid-once"), 1_000_000);
    await settle();
    noteSessionUse(use("sid-once"), 1_060_000);
    noteSessionUse(use("sid-once"), 1_301_000);
    await settle();
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  it("tries a failed write again after half a minute, not with every request", async () => {
    executeRaw.mockRejectedValueOnce(new Error("connection lost")).mockResolvedValue(1);
    noteSessionUse(use("sid-retry"), 1_000_000);
    await settle();
    noteSessionUse(use("sid-retry"), 1_010_000);
    await settle();
    expect(executeRaw).toHaveBeenCalledTimes(1);
    noteSessionUse(use("sid-retry"), 1_031_000);
    await settle();
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });
});
