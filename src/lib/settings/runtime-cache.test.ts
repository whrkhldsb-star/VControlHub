import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { settingRow, findMany } = vi.hoisted(() => ({
  settingRow: { value: null as string | null, fail: false },
  findMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    setting: {
      findMany,
      findUnique: vi.fn(async () => {
        if (settingRow.fail) throw new Error("connection refused");
        return settingRow.value === null ? null : { value: settingRow.value };
      }),
    },
  },
}));

import { getRuntimeSettingNumberCached, primeRuntimeSettingCache, rememberRuntimeSettingNumber, resetRuntimeSettingCache } from "./runtime-cache";
import { RUNTIME_SETTING_KEYS } from "./runtime-definitions";
import { prisma } from "@/lib/db";

describe("getRuntimeSettingNumberCached", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRuntimeSettingCache();
    settingRow.value = null;
    settingRow.fail = false;
    findMany.mockImplementation(async () => {
      if (settingRow.fail) throw new Error("connection refused");
      return settingRow.value === null ? [] : [{ key: "jobs.defaultMaxAttempts", value: settingRow.value }];
    });
    delete process.env.JOB_DEFAULT_MAX_ATTEMPTS;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.JOB_DEFAULT_MAX_ATTEMPTS;
  });

  it("answers from env/default until the persisted value lands, then from the database", async () => {
    settingRow.value = "7";
    process.env.JOB_DEFAULT_MAX_ATTEMPTS = "4";
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(4);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(7);
  });

  it("does not let a read started before a save put the old value back", async () => {
    // The read held the old row (2) when the save remembered 5; finishing
    // later, it cached 2 again for a minute, and new jobs took 2 attempts.
    const findUnique = prisma.setting.findUnique as unknown as ReturnType<typeof vi.fn>;
    let finish!: () => void;
    findUnique.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ value: "2" }); }));
    getRuntimeSettingNumberCached("jobs.defaultMaxAttempts");
    rememberRuntimeSettingNumber("jobs.defaultMaxAttempts", 5);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(5);
  });

  it("keeps following env when no row exists", async () => {
    process.env.JOB_DEFAULT_MAX_ATTEMPTS = "4";
    getRuntimeSettingNumberCached("jobs.defaultMaxAttempts");
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.env.JOB_DEFAULT_MAX_ATTEMPTS = "5";
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(5);
  });

  it("takes a value remembered after a save immediately", () => {
    rememberRuntimeSettingNumber("jobs.defaultMaxAttempts", 9);
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(9);
  });

  it("primes all numbers with one query and resolves missing rows from the live environment", async () => {
    settingRow.value = "7";
    process.env.JOB_DEFAULT_MAX_ATTEMPTS = "4";
    await primeRuntimeSettingCache();
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(7);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { key: { in: RUNTIME_SETTING_KEYS } }, select: { key: true, value: true },
    });
    vi.stubEnv("AUDIT_RETENTION_DAYS", "9");
    expect(getRuntimeSettingNumberCached("retention.auditLogDays")).toBe(9);
    vi.stubEnv("AUDIT_RETENTION_DAYS", "12");
    expect(getRuntimeSettingNumberCached("retention.auditLogDays")).toBe(12);
    expect(prisma.setting.findUnique).not.toHaveBeenCalled();
  });

  it("publishes a batch only for keys whose generation is still current", async () => {
    findMany.mockResolvedValueOnce([
      { key: "jobs.defaultMaxAttempts", value: "2" },
      { key: "retention.auditLogDays", value: "0" },
    ]);
    const pending = primeRuntimeSettingCache();
    rememberRuntimeSettingNumber("jobs.defaultMaxAttempts", 8);
    await pending;
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(8);
    expect(getRuntimeSettingNumberCached("retention.auditLogDays")).toBe(0);
    expect(prisma.setting.findUnique).not.toHaveBeenCalled();
  });

  it("discards a batch from before a cache reset", async () => {
    settingRow.value = "7";
    const pending = primeRuntimeSettingCache();
    resetRuntimeSettingCache();
    await pending;
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(3);
    expect(prisma.setting.findUnique).toHaveBeenCalledOnce();
  });

  it("keeps the previous snapshot on a failed query or invalid policy and retries on a later prime", async () => {
    rememberRuntimeSettingNumber("jobs.defaultMaxAttempts", 6);
    rememberRuntimeSettingNumber("retention.auditLogDays", 21);
    findMany.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([
      { key: "jobs.defaultMaxAttempts", value: "5" },
      { key: "retention.auditLogDays", value: "-1" },
    ]);
    await expect(primeRuntimeSettingCache()).rejects.toThrow("offline");
    await expect(primeRuntimeSettingCache()).rejects.toThrow();
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(6);
    expect(getRuntimeSettingNumberCached("retention.auditLogDays")).toBe(21);
    expect(prisma.setting.findUnique).not.toHaveBeenCalled();
    settingRow.value = "7";
    await primeRuntimeSettingCache();
    expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(7);
  });

  it("keeps the last known database value when a refresh fails", async () => {
    vi.useFakeTimers();
    try {
      settingRow.value = "7";
      process.env.JOB_DEFAULT_MAX_ATTEMPTS = "4";
      await primeRuntimeSettingCache();
      settingRow.fail = true;
      vi.advanceTimersByTime(61_000);
      expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(7);
      await vi.runAllTimersAsync();
      expect(getRuntimeSettingNumberCached("jobs.defaultMaxAttempts")).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });
});
