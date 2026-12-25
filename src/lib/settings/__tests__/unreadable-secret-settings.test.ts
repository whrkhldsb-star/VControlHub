/** @vitest-environment node */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: new Map<string, string>(), decrypts: 0 }));
const mocks = vi.hoisted(() => ({ sendMail: vi.fn(), createTransport: vi.fn(), fetch: vi.fn(), upsert: vi.fn() }));

vi.mock("@/lib/db", () => {
  const setting = {
    findMany: async ({ where }: { where: { key: { in: string[] } } }) =>
      [...state.rows].filter(([key]) => where.key.in.includes(key)).map(([key, value]) => ({ key, value })),
    findUnique: async ({ where }: { where: { key: string } }) => state.rows.has(where.key) ? { key: where.key, value: state.rows.get(where.key)! } : null,
    upsert: mocks.upsert,
  };
  const prisma = { setting, $executeRaw: async () => 0, $transaction: async (work: (tx: unknown) => unknown) => work(prisma) };
  return { prisma };
});
// The real envelope, counted: the settings page's view must not open any secret.
vi.mock("@/lib/crypto/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/crypto/service")>();
  return { ...actual, decrypt: (...args: Parameters<typeof actual.decrypt>) => { state.decrypts += 1; return actual.decrypt(...args); } };
});
vi.mock("nodemailer", () => ({ default: { createTransport: mocks.createTransport } }));

import { encrypt } from "@/lib/crypto/service";
import { getTurnstileConfig } from "@/lib/auth/turnstile";
import { sendAlertEmail } from "@/lib/notification/email";
import { sendAlertTelegram } from "@/lib/notification/telegram";
import { loadOffsiteConfig } from "@/lib/settings/offsite";
import { SettingSecretError } from "@/lib/settings/secrets";
import { getAllSettingsMasked, getSetting, getSettings, setManySettings, testNotificationChannel } from "@/lib/settings/service";

let foreign = "";

beforeAll(() => {
  // Sealed under the key of another installation (or before ENCRYPTION_KEY changed): it does not open here.
  vi.stubEnv("ENCRYPTION_KEY", "w5f-another-installation-key");
  foreign = encrypt("old-password");
  vi.stubEnv("ENCRYPTION_KEY", "w5f-this-installation-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.clearAllMocks();
  // The shared setup restores globals after every test: nothing here may reach Cloudflare.
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockRejectedValue(new Error("no network in this test"));
  state.rows.clear();
  state.decrypts = 0;
  mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
  mocks.sendMail.mockResolvedValue({ accepted: ["ops@example.com"], rejected: [] });
});

const smtp = (pass: string) => {
  for (const [key, value] of Object.entries({
    "smtp.enabled": "true", "smtp.host": "mail.example.com", "smtp.port": "587", "smtp.user": "mailer",
    "smtp.from": "hub@example.com", "smtp.alertRecipients": "ops@example.com", "smtp.pass": pass,
  })) state.rows.set(key, value);
};

const NAMES: Record<string, string> = {
  "smtp.pass": "邮件通知（SMTP） · 密码", "telegram.botToken": "Telegram 告警 · Bot Token",
  "offsite.secretAccessKey": "异地备份（S3 兼容） · Secret Access Key", "security.turnstileSecretKey": "登录人机验证 Secret Key",
};
/** The refusal names the setting and never carries what is stored. */
async function refused(work: Promise<unknown>, key: string) {
  const error = await work.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(SettingSecretError);
  expect(error).toMatchObject({ key, status: 422, code: "BUSINESS_RULE_FAILED" });
  // As the settings page labels it, with its section where the label alone could be anybody's; never by its key.
  expect((error as Error).message).toContain(`“${NAMES[key]}”`);
  expect((error as Error).message).not.toContain(key);
  expect((error as Error).message).not.toContain(foreign);
  expect((error as Error).message).not.toContain("old-password");
}

describe("a secret setting that does not open", () => {
  it("shows as set on the settings page, which opens no secret", async () => {
    state.rows.set("smtp.pass", foreign);
    state.rows.set("telegram.botToken", "plain-text-token");
    state.rows.set("offsite.secretAccessKey", encrypt("readable"));
    state.rows.set("smtp.host", "mail.example.com");
    state.decrypts = 0;
    const masked = await getAllSettingsMasked();
    expect(masked).toMatchObject({
      "smtp.pass": "***", "telegram.botToken": "***", "offsite.secretAccessKey": "***", "offsite.accessKeyId": "", "smtp.host": "mail.example.com",
    });
    expect(state.decrypts).toBe(0);
  });

  it.each([["sealed under another key", () => foreign, "unreadable"], ["stored as plain text", () => "plain-password", "not-sealed"]])(
    "is refused when read, %s, with an error naming the setting", async (_shape, value, problem) => {
      state.rows.set("smtp.pass", value());
      await refused(getSetting("smtp.pass"), "smtp.pass");
      await expect(getSetting("smtp.pass").catch((error: SettingSecretError) => error.problem)).resolves.toBe(problem);
    });

  it("opens a sealed secret and stops only the consumer that uses it", async () => {
    state.rows.set("smtp.pass", foreign);
    state.rows.set("telegram.botToken", encrypt("123:good-token"));
    await expect(getSettings(["telegram.botToken", "telegram.enabled"])).resolves.toEqual({ "telegram.botToken": "123:good-token", "telegram.enabled": "false" });
    await refused(getSettings(["smtp.host", "smtp.pass"]), "smtp.pass");
  });

  it("fails an alert email with the setting's name before any SMTP connection", async () => {
    smtp(foreign);
    await refused(sendAlertEmail({ title: "disk", message: "full" }), "smtp.pass");
    expect(mocks.createTransport).not.toHaveBeenCalled();
    smtp(encrypt("good-password"));
    await expect(sendAlertEmail({ title: "disk", message: "full" })).resolves.toMatchObject({ accepted: ["ops@example.com"] });
    expect(mocks.createTransport.mock.calls[0]![0]).toMatchObject({ auth: { pass: "good-password" } });
  });

  it("fails a Telegram alert with the setting's name before calling Telegram", async () => {
    for (const [key, value] of Object.entries({ "telegram.enabled": "true", "telegram.chatId": "100200", "telegram.botToken": foreign })) state.rows.set(key, value);
    await refused(sendAlertTelegram({ title: "disk", message: "full" }), "telegram.botToken");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("fails the offsite configuration a backup run loads, naming the key", async () => {
    state.rows.set("offsite.accessKeyId", encrypt("AKIA-readable"));
    state.rows.set("offsite.secretAccessKey", foreign);
    await refused(loadOffsiteConfig(), "offsite.secretAccessKey");
  });

  it("fails a channel test that reuses it, and lets one with a typed replacement through", async () => {
    smtp(foreign);
    const page = { "smtp.host": "mail.example.com", "smtp.port": "587", "smtp.user": "mailer", "smtp.from": "hub@example.com", "smtp.alertRecipients": "ops@example.com" };
    await refused(testNotificationChannel("smtp", { ...page, "smtp.pass": "***" }, { username: "w5f-admin" }), "smtp.pass");
    await refused(testNotificationChannel("smtp", page, { username: "w5f-admin" }), "smtp.pass");
    expect(mocks.createTransport).not.toHaveBeenCalled();
    await expect(testNotificationChannel("smtp", { ...page, "smtp.pass": "typed-again" }, { username: "w5f-admin" })).resolves.toMatchObject({ ok: true });
    expect(mocks.createTransport.mock.calls[0]![0]).toMatchObject({ auth: { pass: "typed-again" } });

    state.rows.set("telegram.botToken", foreign);
    await refused(testNotificationChannel("telegram", { "telegram.botToken": "***", "telegram.chatId": "100200" }, { username: "w5f-admin" }), "telegram.botToken");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses a Turnstile site key saved against it before Cloudflare sees anything, and takes a new secret", async () => {
    state.rows.set("security.turnstileSecretKey", foreign);
    await refused(setManySettings([{ key: "security.turnstileSiteKey", value: "0x4AAAAAAAw5fsite" }], "u1"), "security.turnstileSecretKey");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    // Cloudflare answers a good secret's check with invalid-input-response.
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] })));
    await setManySettings([{ key: "security.turnstileSiteKey", value: "0x4AAAAAAAw5fsite" }, { key: "security.turnstileSecretKey", value: "0x4AAAAAAAw5fsecret" }], "u1");
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
  });

  it("refuses the login check instead of switching Turnstile off", async () => {
    state.rows.set("security.turnstileSiteKey", "0x4AAAAAAAw5fsite");
    state.rows.set("security.turnstileSecretKey", foreign);
    await refused(getTurnstileConfig(), "security.turnstileSecretKey");
    state.rows.set("security.turnstileSecretKey", encrypt("0x4AAAAAAAw5fsecret"));
    await expect(getTurnstileConfig()).resolves.toEqual({ siteKey: "0x4AAAAAAAw5fsite", secretKey: "0x4AAAAAAAw5fsecret" });
  });

  it("asks for it again when its endpoint changes, and takes a typed replacement", async () => {
    smtp(foreign);
    await refused(setManySettings([{ key: "smtp.host", value: "mail.other.example" }], "u1"), "smtp.pass");
    expect(mocks.upsert).not.toHaveBeenCalled();
    await setManySettings([{ key: "smtp.host", value: "mail.other.example" }, { key: "smtp.pass", value: "new-password" }], "u1");
    expect(mocks.upsert.mock.calls.map(([call]) => call.where.key)).toEqual(["smtp.host", "smtp.pass"]);
  });
});
