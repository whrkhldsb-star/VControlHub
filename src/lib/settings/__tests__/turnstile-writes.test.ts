// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_SECRET_KEY_SETTING as secretKey, TURNSTILE_SITE_KEY_SETTING as siteKey } from "@/lib/settings/turnstile-preflight";
import { ConflictError, ValidationError } from "@/lib/errors";
import { setManySettings, setSetting } from "../service";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), transaction: vi.fn(), check: vi.fn(), invalidate: vi.fn(),
  tx: { $executeRaw: vi.fn(), setting: { findMany: vi.fn(), upsert: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ prisma: { setting: { findMany: mocks.read }, $transaction: mocks.transaction } }));
vi.mock("@/lib/settings/turnstile-client", () => ({ checkTurnstileSecret: mocks.check }));
vi.mock("../cache-invalidation", () => ({ invalidateSettingCaches: mocks.invalidate }));
vi.mock("@/lib/crypto/service", () => ({
  isEncrypted: (value: string) => value.startsWith("encrypted:"),
  encrypt: (value: string) => "encrypted:" + value,
  decrypt: (value: string) => value.slice("encrypted:".length),
}));

const secret = (value: string) => [{ key: secretKey, value: "encrypted:" + value }];
const site = (value: string) => [{ key: siteKey, value }];

describe("settings Turnstile preflight", () => {
  const events: string[] = [];
  beforeEach(() => {
    vi.resetAllMocks();
    events.length = 0;
    mocks.read.mockResolvedValue([]);
    mocks.tx.setting.findMany.mockResolvedValue([]);
    mocks.transaction.mockImplementation(async (write) => {
      events.push("begin");
      try {
        const result = await write(mocks.tx);
        events.push("commit");
        return result;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    });
    mocks.tx.$executeRaw.mockImplementation(() => { events.push("lock"); });
    mocks.check.mockImplementation(async (key) => { events.push("check " + key); return null; });
    mocks.invalidate.mockImplementation(() => { events.push("invalidate"); });
  });

  it("rechecks a site-only change before saving the secret once, even if its plaintext is unchanged", async () => {
    mocks.read.mockResolvedValue(site("old"));
    mocks.tx.setting.findMany.mockResolvedValue(site("new"));
    await setSetting(secretKey, "  candidate  ", "actor");
    expect(events).toEqual([
      "check candidate", "begin", "lock", "rollback",
      "check candidate", "begin", "lock", "commit", "invalidate",
    ]);
    expect(mocks.tx.$executeRaw).toHaveBeenCalledBefore(mocks.tx.setting.findMany);
    expect(mocks.tx.setting.upsert).toHaveBeenCalledExactlyOnceWith({
      where: { key: secretKey },
      create: { key: secretKey, value: "encrypted:candidate", updatedBy: "actor" },
      update: { value: "encrypted:candidate", updatedBy: "actor" },
    });
  });

  it("refuses a newly staged secret that appeared before the lock without writing any of the batch", async () => {
    mocks.tx.setting.findMany.mockResolvedValue(secret("rejected"));
    mocks.check.mockResolvedValue("invalid-secret");
    const save = setManySettings([...site("on"), { key: "jobs.defaultMaxAttempts", value: "4" }]);
    await expect(save).rejects.toMatchObject({
      details: { field: secretKey, reason: "backend.settings.turnstileSecretRejected" },
    });
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith("rejected");
    expect(events).toEqual(["begin", "lock", "rollback"]);
    expect(mocks.tx.setting.upsert).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it("checks an explicit secret while disabled and refuses a definitive rejection", async () => {
    mocks.check.mockResolvedValue("invalid-secret");
    await expect(setSetting(secretKey, "wrong")).rejects.toBeInstanceOf(ValidationError);
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith("wrong");
    expect(mocks.tx.setting.upsert).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it("bounds repeated concurrent rotations and never commits a stale verdict", async () => {
    mocks.read.mockResolvedValue(secret("first"));
    mocks.tx.setting.findMany.mockResolvedValueOnce(secret("second"))
      .mockResolvedValueOnce(secret("third")).mockResolvedValueOnce(secret("fourth"));
    await expect(setSetting(siteKey, "on")).rejects.toBeInstanceOf(ConflictError);
    expect(mocks.check.mock.calls.flat()).toEqual(["first", "second", "third"]);
    expect(events.filter((event) => event === "rollback")).toHaveLength(3);
    expect(mocks.tx.setting.upsert).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it("clears either key and keeps a site key with a cleared secret without contacting Cloudflare", async () => {
    mocks.read.mockResolvedValue(secret("old"));
    mocks.tx.setting.findMany.mockResolvedValue(secret("old"));
    await setSetting(siteKey, "");
    await setSetting(secretKey, "");
    const empty = [{ key: secretKey, value: "" }];
    mocks.read.mockResolvedValue(empty);
    mocks.tx.setting.findMany.mockResolvedValue(empty);
    await setSetting(siteKey, "site");
    expect(mocks.check).not.toHaveBeenCalled();
    expect(mocks.tx.setting.upsert.mock.calls.map(([query]) => query.update.value)).toEqual(["", "", "site"]);
  });
});
