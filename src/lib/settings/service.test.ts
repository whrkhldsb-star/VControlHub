import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  setting: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
  auditLog: {
    findMany: vi.fn(),
  },
  user: {
    findMany: vi.fn(async (): Promise<Array<{ id: string; username: string; displayName: string | null }>> => []),
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/crypto/service", () => ({
  encrypt: (value: string) => `encrypted:${value}`,
  decrypt: (value: string) => value.replace(/^encrypted:/, ""),
  isEncrypted: (value: string) => value.startsWith("encrypted:"),
}));

const { getAiMaxFullAutoTtlMinutes, getAllSettingsMasked, getSetting, getSettingUpdateMetadata, setManySettings, setSetting } = await import("./service");

it("drops retired and protected pages when reading navigation for the shell and settings form", async () => {
  const key = "navigation.hiddenPages";
  const row = { key, value: "/ai,/gone,/dashboard,/media" };
  prismaMock.setting.findUnique.mockResolvedValueOnce(row);
  prismaMock.setting.findMany.mockResolvedValueOnce([row]);
  expect(await getSetting(key)).toBe("/media,/ai");
  expect((await getAllSettingsMasked())[key]).toBe("/media,/ai");
});

it("reads a fresh validated Full Auto ceiling for each grant", async () => {
  prismaMock.setting.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ value: "60" }).mockResolvedValueOnce({ value: "10081" }).mockRejectedValueOnce(new Error("read failed"));
  await expect(getAiMaxFullAutoTtlMinutes()).resolves.toBe(240);
  await expect(getAiMaxFullAutoTtlMinutes()).resolves.toBe(60);
  await expect(getAiMaxFullAutoTtlMinutes()).rejects.toThrow();
  await expect(getAiMaxFullAutoTtlMinutes()).rejects.toThrow("read failed");
});

describe("empty secrets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.setting.findMany.mockResolvedValue([]);
    prismaMock.$transaction.mockImplementation(async (write) => write(prismaMock));
  });

  it("filters public settings before reading rows and gives a fresh SMTP form the TLS default", async () => {
    const rows = Array.from({ length: 505 }, (_, i) => ({ key: "internal." + i, value: "1" }));
    rows.push({ key: "smtp.host", value: "mail.test" });
    prismaMock.setting.findMany.mockImplementationOnce(async ({ where, take }) =>
      rows.filter((r) => !where || where.key.in.includes(r.key)).slice(0, take ?? rows.length));
    const masked = await getAllSettingsMasked();
    expect(masked).toMatchObject({ "smtp.host": "mail.test", "smtp.requireTls": "false" });
    expect(masked).not.toHaveProperty("internal.0");
  });

  it("keeps credential rotation independent of a concurrent offsite region edit", async () => {
    const { saveOffsiteConfig } = await import("@/lib/settings/offsite");
    prismaMock.setting.findMany.mockResolvedValue([{ key: "offsite.secretAccessKey", value: "original" }]);
    await Promise.all([saveOffsiteConfig({ region: "west", secretAccessKey: "***" }), saveOffsiteConfig({ secretAccessKey: "rotated" })]);
    expect(prismaMock.setting.upsert.mock.calls.map(([call]) => [call.where.key, call.update.value]).sort()).toEqual([
      ["offsite.region", "west"], ["offsite.secretAccessKey", "encrypted:rotated"],
    ]);
  });

  it("stores an empty secret as empty, not as the encryption of nothing", async () => {
    // encrypt("") gave a value like salt:iv:tag: that read back as a 75-character "password": the settings page
    // showed "***" for a secret nobody set, and an empty Turnstile secret refused every login.
    await setSetting("smtp.pass", "");
    await setManySettings([{ key: "telegram.botToken", value: "" }, { key: "smtp.user", value: "mailer" }]);
    const stored = prismaMock.setting.upsert.mock.calls.map((call) => call[0].update.value);
    expect(stored).toEqual(["", "", "mailer"]);

    await setSetting("smtp.pass", "s3cret");
    expect(prismaMock.setting.upsert.mock.calls.at(-1)![0].update.value).toBe("encrypted:s3cret");
  });
});

describe("settings service audit metadata", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps each setting key to its latest settings.update actor and timestamp", async () => {
    const newest = new Date("2026-06-02T03:04:05Z");
    // The row is written, then its audit entry, a moment later.
    const dbUpdatedAt = new Date(newest.getTime() - 20);
    const older = new Date("2026-06-01T03:04:05Z");

    prismaMock.setting.findMany.mockResolvedValueOnce([
      { key: "runtime.commandExecutionTimeoutMs", updatedAt: dbUpdatedAt, updatedBy: "u2" },
    ]);
    prismaMock.user.findMany.mockResolvedValueOnce([{ id: "u2", username: "alice", displayName: "Alice Admin" }]);
    prismaMock.auditLog.findMany.mockResolvedValueOnce([
      {
        actorId: "u2",
        createdAt: newest,
        detail: { keys: ["runtime.commandExecutionTimeoutMs", "smtp.pass"] },
        actor: { username: "alice", displayName: "Alice Admin" },
      },
      {
        actorId: "u1",
        createdAt: older,
        detail: { keys: ["runtime.commandExecutionTimeoutMs"] },
        actor: { username: "old", displayName: null },
      },
    ]);

    const result = await getSettingUpdateMetadata(["runtime.commandExecutionTimeoutMs", "smtp.pass", "platform.name"]);

    expect(prismaMock.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: "settings.update" },
      orderBy: { createdAt: "desc" },
      take: 100,
    }));
    expect(result["runtime.commandExecutionTimeoutMs"]).toEqual({
      updatedAt: dbUpdatedAt,
      actorId: "u2",
      actorName: "Alice Admin",
    });
    expect(result["smtp.pass"]).toEqual({
      updatedAt: newest,
      actorId: "u2",
      actorName: "Alice Admin",
    });
    expect(result["platform.name"]).toEqual({ updatedAt: null, actorId: null, actorName: null });
  });

  it("does not credit a newer change to the author of an older audit entry", async () => {
    // The latest save's audit write failed (audit is best effort): naming
    // the previous editor would attribute their change wrongly.
    const saved = new Date("2026-06-02T12:00:00Z");
    prismaMock.setting.findMany.mockResolvedValueOnce([{ key: "platform.name", updatedAt: saved, updatedBy: null }]);
    prismaMock.auditLog.findMany.mockResolvedValueOnce([
      { actorId: "u-old", createdAt: new Date("2026-06-02T10:00:00Z"), detail: { keys: ["platform.name"] }, actor: { username: "old", displayName: null } },
    ]);
    const result = await getSettingUpdateMetadata(["platform.name"]);
    expect(result["platform.name"]).toEqual({ updatedAt: saved, actorId: null, actorName: null });
  });

  it("names the writer recorded on the row, whatever the audit log says", async () => {
    // The newest save's audit write failed; an older entry by someone else exists.
    const saved = new Date("2026-06-02T12:00:00Z");
    prismaMock.setting.findMany.mockResolvedValueOnce([{ key: "platform.name", updatedAt: saved, updatedBy: "u-new" }]);
    prismaMock.auditLog.findMany.mockResolvedValueOnce([
      { actorId: "u-old", createdAt: new Date("2026-06-02T11:59:58Z"), detail: { keys: ["platform.name"] }, actor: { username: "old", displayName: null } },
    ]);
    prismaMock.user.findMany.mockResolvedValueOnce([{ id: "u-new", username: "new", displayName: "New Editor" }]);
    const result = await getSettingUpdateMetadata(["platform.name"]);
    expect(result["platform.name"]).toEqual({ updatedAt: saved, actorId: "u-new", actorName: "New Editor" });
  });

  it("credits no audit entry for a row without a writer: the system stored it", async () => {
    // An entry right after the change is a coincidence: rows from before the writer column got theirs from it once.
    const saved = new Date("2026-06-02T12:00:00Z");
    prismaMock.setting.findMany.mockResolvedValueOnce([{ key: "platform.name", updatedAt: saved, updatedBy: null }]);
    prismaMock.auditLog.findMany.mockResolvedValueOnce([
      { actorId: "u-old", createdAt: new Date("2026-06-02T12:00:02Z"), detail: { keys: ["platform.name"] }, actor: { username: "old", displayName: null } },
    ]);
    const result = await getSettingUpdateMetadata(["platform.name"]);
    expect(result["platform.name"]).toEqual({ updatedAt: saved, actorId: null, actorName: null });
  });
});

