import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A development machine crossed the CPU rule again and again, and every opening after the cooldown was another
 * message on a phone. After `alerts.repeatPushLimit` openings within 24 hours, mail, Telegram, WeChat and QQ get
 * nothing more for that rule and server until the openings thin out; the in-app notice and the webhook go on, and an
 * escalation pushes whatever came before it.
 */
const { prismaMock, platformSend, webhook, inApp, settings } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    setting: { findUnique: vi.fn(), findMany: vi.fn(async () => []), createMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    alertIncident: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn(), updateManyAndReturn: vi.fn(), findMany: vi.fn() },
    server: { findMany: vi.fn(async () => []), findFirst: vi.fn() },
    user: { findMany: vi.fn() },
  },
  platformSend: vi.fn(),
  webhook: vi.fn(),
  inApp: vi.fn(),
  settings: { limit: 3 },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock, isUniqueViolation: () => false }));
vi.mock("@/lib/alert/delivery-intent", async (original) => ({
  ...await original<typeof import("@/lib/alert/delivery-intent")>(),
  currentDeliveryChannels: async () => ["in_app", "webhook", "email", "qq"],
}));
vi.mock("@/lib/notification/service", () => ({ createNotificationOnce: inApp }));
vi.mock("@/lib/notification/platform-channels", () => ({ sendToPlatformChannel: platformSend }));
vi.mock("@/lib/security/webhook-url", () => ({ fetchWebhookSafely: webhook }));
vi.mock("@/lib/settings/runtime", () => ({
  getRuntimeSettingNumber: async (key: string) => (key === "alerts.repeatPushLimit" ? settings.limit : 8),
}));

import { t } from "@/lib/i18n/service-translations";
import { escalateOverdueAlertIncidents, openOrRefreshAlertIncident, resolveAlertIncident } from "../incidents";
import { retryPendingIncidentDelivery } from "../incident-delivery";
import { channelsOfOpening, openingPushes, openingsWithinDay, REMEMBERED_OPENINGS, rememberOpening } from "../repeat-openings";

const HOUR = 3_600_000;
const channels = ["in_app", "webhook", "email", "qq"];
const fire = {
  ruleId: "r1", ruleName: "CPU 使用率过高（≥ 90%）", serverId: "s1", serverName: "dev-box", metric: "cpu_usage", operator: "gte",
  threshold: 90, value: 96, notifyChannels: channels, webhookUrl: "https://hooks.example.test/a", title: "告警：dev-box CPU 使用率",
  message: "CPU 使用率过高（≥ 90%）：CPU 使用率 ≥ 90%（当前 96%）",
};
const hoursAgo = (...hours: number[]) => hours.map((h) => new Date(Date.now() - h * HOUR));
const resolved = (recentOpenings: Date[]) => ({
  id: "inc1", fingerprint: "r1::s1::cpu_usage", ruleId: "r1", serverId: "s1", serverName: "dev-box", metric: "cpu_usage", status: "RESOLVED",
  level: 1, title: fire.title, message: fire.message, createdAt: new Date(Date.now() - 2 * HOUR), lastNotifiedAt: new Date(Date.now() - 2 * HOUR),
  resolvedAt: new Date(Date.now() - HOUR), recentOpenings, pushesHeld: false, pendingNotifyChannels: [], notifyAttempts: 1, nextNotifyAt: null,
});
/** The row the reopening wrote, as the database answers it. */
const reopened = () => prismaMock.alertIncident.updateManyAndReturn.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => [{ ...resolved([]), ...data, id: "inc1" }]);
const written = () => prismaMock.alertIncident.updateManyAndReturn.mock.calls.at(-1)![0].data as { recentOpenings: Date[]; pushesHeld: boolean; pendingNotifyChannels: string[] };
const pushedTo = () => platformSend.mock.calls.map(([channel]) => channel);

beforeEach(() => {
  vi.clearAllMocks();
  settings.limit = 3;
  prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prismaMock));
  prismaMock.$executeRaw.mockResolvedValue(1);
  prismaMock.alertIncident.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.alertIncident.findFirst.mockResolvedValue({ id: "inc1" });
  prismaMock.user.findMany.mockResolvedValue([{ id: "admin" }]);
  inApp.mockResolvedValue({});
  webhook.mockResolvedValue({ ok: true, response: { ok: true } });
  platformSend.mockResolvedValue({ accepted: ["owner"], rejected: [] });
});

describe("counting an incident's openings", () => {
  it("keeps the last 24 hours, this opening last, and at most a bounded list", () => {
    const now = new Date();
    const [old, day, hour] = hoursAgo(30, 23, 1);
    expect(rememberOpening([old!, day!, hour!], now)).toEqual([day, hour, now]);
    expect(rememberOpening([], now)).toEqual([now]);
    const many = Array.from({ length: 100 }, (_, i) => new Date(now.getTime() - (i + 1) * 60_000));
    expect(rememberOpening(many, now)).toHaveLength(REMEMBERED_OPENINGS);
    expect(rememberOpening(many, now).at(-1)).toBe(now);
    expect(openingsWithinDay(hoursAgo(25, 20, 3), now)).toBe(2);
  });

  it("pushes up to the limit, says so on the last one, holds the rest, and 0 means no limit", () => {
    expect(openingPushes(2, 3)).toEqual({ held: false, last: false });
    expect(openingPushes(3, 3)).toEqual({ held: false, last: true });
    expect(openingPushes(4, 3)).toEqual({ held: true, last: false });
    expect(openingPushes(REMEMBERED_OPENINGS, 50)).toEqual({ held: true, last: false });
    expect(openingPushes(40, 0)).toEqual({ held: false, last: false });
    expect(channelsOfOpening(["in_app", "email", "telegram", "wechat", "qq", "webhook"], true)).toEqual(["in_app", "webhook"]);
    expect(channelsOfOpening(channels, false)).toEqual(channels);
  });

  it("says it in one sentence in the platform's language, Chinese and English", () => {
    expect(t("backend.alert.repeatLimit", "zh", { message: fire.message, count: 3 })).toBe(
      "CPU 使用率过高（≥ 90%）：CPU 使用率 ≥ 90%（当前 96%）。24 小时内第 3 次。接下来的同一告警只在站内提示。本来就忙的机器，可在告警的“⋯”里让规则不再监视它。");
    expect(t("backend.alert.repeatLimit", "en", { message: "CPU high: CPU usage ≥ 90% (current 96%)", count: 3 })).toBe(
      "CPU high: CPU usage ≥ 90% (current 96%). Opened 3 times in 24 hours: from now on the same alert only shows on the site. For a machine that is busy by design, “⋯” on the incident lets the rule stop watching it.");
  });
});

describe("what each channel gets", () => {
  it("pushes the last allowed opening with the sentence, to mail and QQ only", async () => {
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(20, 10)));
    reopened();
    await openOrRefreshAlertIncident(fire);
    expect(written()).toMatchObject({ pushesHeld: false, pendingNotifyChannels: channels });
    expect(written().recentOpenings).toHaveLength(3);
    expect(pushedTo().sort()).toEqual(["email", "qq"]);
    expect(platformSend.mock.calls[0]![1].message).toContain("24 小时内第 3 次。接下来的同一告警只在站内提示。");
    expect(JSON.parse(webhook.mock.calls[0]![1].body).message).toBe(fire.message);
    expect(inApp.mock.calls[0]![0].message).toBe(fire.message);
  });

  it("holds every push of the opening after it, which is neither pending nor failed", async () => {
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(20, 10, 3)));
    reopened();
    const result = await openOrRefreshAlertIncident(fire);
    expect(written()).toMatchObject({ pushesHeld: true, pendingNotifyChannels: ["in_app", "webhook"] });
    expect(platformSend).not.toHaveBeenCalled();
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(inApp).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ fired: true, failedChannels: [], deliveredChannels: ["in_app", "webhook"] });
    const state = prismaMock.alertIncident.updateMany.mock.calls.at(-1)![0].data;
    expect(state).toMatchObject({ pendingNotifyChannels: [], nextNotifyAt: null, lastNotifyError: null });
  });

  it("holds nothing back for a rule that has no channel outside the site", async () => {
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(20, 10, 3)));
    reopened();
    await openOrRefreshAlertIncident({ ...fire, notifyChannels: ["in_app", "webhook"] });
    expect(written()).toMatchObject({ pushesHeld: false, pendingNotifyChannels: ["in_app", "webhook"] });
    expect(written().recentOpenings).toHaveLength(4);
  });

  it("pushes again once fewer openings than the limit lie within the last 24 hours, and always without a limit", async () => {
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(30, 26, 25, 2)));
    reopened();
    await openOrRefreshAlertIncident(fire);
    expect(written().recentOpenings).toHaveLength(2);
    expect(pushedTo().sort()).toEqual(["email", "qq"]);
    expect(platformSend.mock.calls[0]![1].message).toBe(fire.message);

    vi.clearAllMocks();
    settings.limit = 0;
    platformSend.mockResolvedValue({ accepted: ["owner"], rejected: [] });
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(9, 8, 7, 6, 5, 4, 3, 2)));
    await openOrRefreshAlertIncident(fire);
    expect(written()).toMatchObject({ pushesHeld: false });
    expect(pushedTo().sort()).toEqual(["email", "qq"]);
  });

  it("lets one of two processes reopen at once, and counts that opening once", async () => {
    prismaMock.alertIncident.findUnique.mockResolvedValue(resolved(hoursAgo(5)));
    let first = true;
    prismaMock.alertIncident.updateManyAndReturn.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      if (!first) return [];
      first = false;
      return [{ ...resolved([]), ...data }];
    });
    const results = await Promise.all([openOrRefreshAlertIncident(fire), openOrRefreshAlertIncident(fire)]);
    expect(results.map((r) => r.fired).sort()).toEqual([false, true]);
    const attempts = prismaMock.alertIncident.updateManyAndReturn.mock.calls.map(([args]) => args);
    // Both decided from the same row, and only a row still RESOLVED as read takes the write.
    expect(attempts.map((args) => (args.data.recentOpenings as Date[]).length)).toEqual([2, 2]);
    expect(attempts.every((args) => args.where.status === "RESOLVED")).toBe(true);
    expect(pushedTo()).toHaveLength(2);
  });

  it("does not push the recovery of a held opening, and does push one that was pushed", async () => {
    const input = { ruleId: "r1", ruleName: fire.ruleName, serverId: "s1", metric: "cpu_usage", title: "告警恢复：dev-box CPU 使用率",
      message: "CPU 使用率过高（≥ 90%）：CPU 使用率 已回到正常范围（阈值 ≥ 90%）", notifyChannels: channels, webhookUrl: fire.webhookUrl };
    const open = { ...resolved([]), status: "OPEN", resolvedAt: null, createdAt: new Date(Date.now() - 6 * 60_000) };
    prismaMock.alertIncident.findUnique.mockResolvedValue({ ...open, pushesHeld: true });
    await resolveAlertIncident(input);
    expect(platformSend).not.toHaveBeenCalled();
    expect(webhook).toHaveBeenCalledTimes(1);
    // The recovery says how long it lasted.
    expect(JSON.parse(webhook.mock.calls[0]![1].body).message).toBe(`${input.message}，告警持续 6 分钟`);

    vi.clearAllMocks();
    webhook.mockResolvedValue({ ok: true, response: { ok: true } });
    prismaMock.alertIncident.findUnique.mockResolvedValue({ ...open, pushesHeld: false });
    await resolveAlertIncident(input);
    expect(pushedTo().sort()).toEqual(["email", "qq"]);
  });

  it("retries only what the opening sent: never a held channel, and the last push with its sentence", async () => {
    const due = { ...resolved([]), status: "OPEN", nextNotifyAt: new Date(Date.now() - 1000), notifyAttempts: 1 };
    await retryPendingIncidentDelivery({ ...due, recentOpenings: hoursAgo(4, 3, 2, 1), pendingNotifyChannels: ["webhook"] }, fire, new Date());
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(platformSend).not.toHaveBeenCalled();

    await retryPendingIncidentDelivery({ ...due, recentOpenings: hoursAgo(3, 2, 1), pendingNotifyChannels: ["email"] }, fire, new Date());
    expect(pushedTo()).toEqual(["email"]);
    expect(platformSend.mock.calls[0]![1].message).toContain("24 小时内第 3 次");
  });

  it("pushes an escalation of a held opening to every channel, and lets its recovery push", async () => {
    const incident = {
      ...resolved(hoursAgo(5, 4, 3, 0.5)), status: "OPEN", resolvedAt: null, pushesHeld: true,
      createdAt: new Date(Date.now() - HOUR), lastNotifiedAt: new Date(Date.now() - HOUR), escalationMinutes: null,
      rule: { id: "r1", name: fire.ruleName, enabled: true, metric: "cpu_usage", teamId: null, serverIds: [], excludedServerIds: [], silenceWindows: [],
        escalationMinutes: 30, notifyChannels: channels, onCallUserIds: [], webhookUrl: fire.webhookUrl, updatedAt: new Date() },
    };
    prismaMock.alertIncident.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([incident]).mockResolvedValue([]);
    prismaMock.server.findFirst.mockResolvedValue({ id: "s1" });
    const result = await escalateOverdueAlertIncidents();
    expect(result.escalated).toBe(1);
    const claim = prismaMock.alertIncident.updateMany.mock.calls.find(([args]) => args.data.level === 2)![0].data;
    expect(claim).toMatchObject({ pushesHeld: false, pendingNotifyChannels: channels });
    expect(pushedTo().sort()).toEqual(["email", "qq"]);
  });
});
