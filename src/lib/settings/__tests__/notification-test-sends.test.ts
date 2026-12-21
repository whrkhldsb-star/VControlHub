// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { fireEvent, screen } from "@testing-library/react";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});
const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  createServerProfile: vi.fn(),
  createSshKey: vi.fn(),
  setServerDirectGatewayEnabled: vi.fn(),
  audit: vi.fn(async () => undefined),
  resolve: vi.fn(),
  impact: vi.fn(),
  bindings: vi.fn(),
  fileProxies: vi.fn(),
  pendingWrites: vi.fn(),
  sendEmail: vi.fn(),
  sendTelegram: vi.fn(),
  apiPost: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.apiPost } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/settings/smtp-transport", () => ({ sendSmtpEmail: mocks.sendEmail }));
vi.mock("@/lib/settings/telegram-transport", () => ({ sendTelegramMessage: mocks.sendTelegram }));

import { encrypt } from "@/lib/crypto/service";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { t as serviceT } from "@/lib/i18n/service-translations";

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("S2-P2-12 · SMTP and Telegram can be tested with the values on the page", () => {
  const stored = [
    { key: "smtp.host", value: "smtp.example.com" }, { key: "smtp.port", value: "587" }, { key: "smtp.user", value: "alerts" },
    { key: "smtp.pass", value: encrypt("stored-pass") }, { key: "smtp.from", value: "hub@example.com" },
    { key: "telegram.botToken", value: encrypt("123456:stored-token") }, { key: "telegram.chatId", value: "-100200" },
  ];

  beforeEach(() => {
    db.setting.findMany.mockResolvedValue(stored);
  });

  it("sends a test mail with unsaved values, the stored password only to the server it was saved for", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    mocks.sendEmail.mockResolvedValue({ accepted: ["ops@example.com"], rejected: [] });
    const sameServer = await testNotificationChannel("smtp", { "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" });
    expect(sameServer).toEqual({ ok: true, delivered: ["ops@example.com"], failed: [] });
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: ["ops@example.com"] }), expect.objectContaining({ enabled: true, host: "smtp.example.com", pass: "stored-pass" }));

    await expect(testNotificationChannel("smtp", { "smtp.host": "evil.example", "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" }))
      .rejects.toThrow(serviceT("backend.settings.testChannel.retypeSmtpPassword"));
    await expect(testNotificationChannel("smtp", { "smtp.alertRecipients": "" }, { username: "admin" }))
      .rejects.toThrow(serviceT("backend.settings.testChannel.noRecipients"));

    mocks.sendEmail.mockRejectedValueOnce(new Error("Invalid login: 535 stored-pass rejected"));
    const failed = await testNotificationChannel("smtp", { "smtp.pass": "***", "smtp.alertRecipients": "ops@example.com" }, { username: "admin" });
    // The transport's reason, never the credential.
    expect(failed).toEqual({ ok: false, delivered: [], failed: [], error: "Invalid login: 535 *** rejected" });
  });

  it("binds omitted and masked SMTP passwords to the saved endpoint but accepts a retyped password", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    const send = (values: Record<string, string>) =>
      testNotificationChannel("smtp", { "smtp.alertRecipients": "ops@example.com", ...values }, { username: "admin" });
    await expect(send({ "smtp.host": "other.example" })).rejects.toMatchObject({ status: 400 });
    await expect(send({ "smtp.requireTls": "true", "smtp.pass": "***" })).rejects.toMatchObject({ status: 400 });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    mocks.sendEmail.mockResolvedValueOnce({ accepted: ["ops@example.com"], rejected: [] });
    await expect(send({ "smtp.host": "other.example", "smtp.user": "other", "smtp.pass": "stored-pass" })).resolves.toMatchObject({ ok: true });
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ host: "other.example", user: "other", pass: "stored-pass" }));
    db.setting.findMany.mockResolvedValueOnce(stored.filter(row => row.key !== "smtp.pass"));
    mocks.sendEmail.mockResolvedValueOnce({ accepted: ["ops@example.com"], rejected: [] });
    await expect(send({ "smtp.host": "other.example" })).resolves.toMatchObject({ ok: true });
  });

  it("sends a Telegram test to each chat id and says which refused it", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    mocks.sendTelegram.mockImplementation(async (chatId: string) => {
      if (chatId === "@missing") throw new Error("Telegram API error: chat not found (123456:stored-token)");
      return { chatId };
    });
    const result = await testNotificationChannel("telegram", { "telegram.botToken": "***", "telegram.chatId": "-100200, @missing" }, { username: "admin" });
    expect(result).toEqual({ ok: false, delivered: ["-100200"], failed: [{ target: "@missing", reason: "Telegram API error: chat not found (***)", transport: true }] });
    expect(mocks.sendTelegram).toHaveBeenCalledWith("-100200", expect.any(String), { botToken: "123456:stored-token" });
  });

  it("reports the recipients outside the test batch", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    const addresses = Array.from({ length: 11 }, (_, i) => `ops${i}@example.com`);
    mocks.sendEmail.mockResolvedValue({ accepted: addresses.slice(0, 10), rejected: [] });
    const result = await testNotificationChannel("smtp", { "smtp.alertRecipients": addresses.join(",") }, { username: "admin" });
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual([{ target: addresses[10], reason: expect.stringContaining("10") }]);
  });

  it("shows the outcome next to the section's Send test button", async () => {
    const { ChannelTestPanel } = await import("@/app/settings/settings-section-extras");
    mocks.apiPost.mockResolvedValueOnce({ ok: true, delivered: ["ops@example.com"], failed: [] });
    renderWithI18n(createElement(ChannelTestPanel, { channel: "smtp", settings: { "smtp.host": "smtp.example.com", "smtp.pass": "***", "other.key": "x" } }), { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Send test" }));
    expect(await screen.findByText("Test message sent to ops@example.com")).toBeInTheDocument();
    const [url, body] = mocks.apiPost.mock.calls[0]!;
    expect(url).toBe("/api/settings/test-channel");
    expect(body.channel).toBe("smtp");
    expect(body.values).not.toHaveProperty("other.key");
  });
});
