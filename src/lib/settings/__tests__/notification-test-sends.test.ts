/**
 * Fable UX audit, wave 4A — regression tests for the Shard 2 findings (servers, quick services, remote
 * desktop, password, settings) and their UX polish.
 *
 *   S2-P2-1   Quick Services: a queued job was followed for 8 seconds, then forgotten; failures said nothing
 *   S2-P2-2   Add VPS / Add SSH key in the all-customers view failed only after the form was filled in
 *   S2-P2-3   the duplicate-host guard ignored the port and the kind of node
 *   S2-P2-5   Windows nodes took only a public IPv4 literal, even from a platform administrator
 *   S2-P2-6   every remote-desktop failure read "connection failed"
 *   S2-P2-7   a server transfer listed its blockers only after it was confirmed, and refused stale pages vaguely
 *   S2-P2-8   one SSH terminal per server; a connected shell closed on a misclick
 *   S2-P2-10  policy mistakes spent the five tries of the current password
 *   S2-P2-12  SMTP and Telegram could not be tested before the first real alert
 *   S2-P2-13  the approval-policy preview asked for raw server ids
 *   S2-P2-15  Turnstile could be turned on with a pair of keys that refuses every login
 *   polish    batch limit message, direct-gateway audit domain, login detail/username, 2FA paste, settings diff
 */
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
vi.mock("@/lib/notification/email", async (original) => ({
  ...(await original<typeof import("@/lib/notification/email")>()),
  sendEmail: mocks.sendEmail,
}));
vi.mock("@/lib/notification/telegram", async (original) => ({
  ...(await original<typeof import("@/lib/notification/telegram")>()),
  sendTelegramMessage: mocks.sendTelegram,
}));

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

/* ── S2-P2-12 Notification channel test ─────────────────────────── */

describe("S2-P2-12 · SMTP and Telegram can be tested with the values on the page", () => {
  const stored = [
    { key: "smtp.host", value: "smtp.example.com" }, { key: "smtp.port", value: "587" }, { key: "smtp.user", value: "alerts" },
    { key: "smtp.pass", value: "stored-pass" }, { key: "smtp.from", value: "hub@example.com" },
    { key: "telegram.botToken", value: "123456:stored-token" }, { key: "telegram.chatId", value: "-100200" },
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

  it("sends a Telegram test to each chat id and says which refused it", async () => {
    const { testNotificationChannel } = await import("@/lib/settings/service");
    mocks.sendTelegram.mockImplementation(async (chatId: string) => {
      if (chatId === "@missing") throw new Error("Telegram API error: chat not found (123456:stored-token)");
      return { chatId };
    });
    const result = await testNotificationChannel("telegram", { "telegram.botToken": "***", "telegram.chatId": "-100200, @missing" }, { username: "admin" });
    expect(result).toEqual({ ok: false, delivered: ["-100200"], failed: [{ target: "@missing", reason: "Telegram API error: chat not found (***)" }] });
    expect(mocks.sendTelegram).toHaveBeenCalledWith("-100200", expect.any(String), { botToken: "123456:stored-token" });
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
