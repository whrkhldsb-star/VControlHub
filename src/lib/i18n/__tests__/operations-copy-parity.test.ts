import { beforeEach, describe, expect, it, vi } from "vitest";
import * as alertCopy from "@/lib/i18n/dictionaries/alert-rules-page";
import * as backupsCopy from "@/lib/i18n/dictionaries/backups-page";
import * as itsmCopy from "@/lib/i18n/dictionaries/itsm-page";
import * as notificationCopy from "@/lib/i18n/dictionaries/notification-messages";
import * as opsCopy from "@/lib/i18n/dictionaries/ops-hardening-api";
import * as ticketCopy from "@/lib/i18n/dictionaries/tickets-detail";

const { db, outbox, guard } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      itsmEvent: { findFirst: fn(), findMany: fn(), findUnique: fn(), update: fn() },
      team: { findFirst: fn(), findMany: fn() },
      user: { findMany: fn() },
      server: { findMany: fn() },
      userServerAccess: { findFirst: fn() },
    },
    outbox: {
      scheduleDelivery: vi.fn(), lockOutboundStream: vi.fn(), readTicketSnapshot: vi.fn(),
      enqueueTicketEvent: vi.fn(), listOutboundBacklog: vi.fn(), eventsWithQueuedDelivery: vi.fn(),
    },
    guard: { session: null as unknown },
    audit: vi.fn(),
  };
});

const operator = { userId: "u_ops", username: "ops", roles: ["operator" as const], mustChangePassword: false, currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  for (const group of Object.values(db)) {
    if (typeof group === "function") (group as ReturnType<typeof vi.fn>).mockReset();
    else for (const method of Object.values(group)) method.mockReset();
  }
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
  db.$queryRaw.mockResolvedValue([]);
  outbox.eventsWithQueuedDelivery.mockResolvedValue(new Set());
  outbox.listOutboundBacklog.mockResolvedValue(new Map());
  guard.session = operator;
});

describe("copy added by the wave exists in both languages", () => {
  const dictionaries = { alert: alertCopy, itsm: itsmCopy, ticket: ticketCopy, notification: notificationCopy, backups: backupsCopy, ops: opsCopy };
  const added = {
    alert: [
      "alertRulesPage.onCall.title", "alertRulesPage.onCall.body", "alertRulesPage.onCall.desc",
      "alertRulesPage.incidents.managedByPlatform", "alertRulesPage.incidents.managedByPlatformHint",
      "alertRulesPage.incidents.focusResolvedTitle", "alertRulesPage.incidents.focusResolvedAt", "alertRulesPage.incidents.focusResolved",
      "alertRulesPage.incidents.focusMissingTitle", "alertRulesPage.incidents.focusMissing",
      "alertRulesPage.toast.testSkipped", "alertRulesPage.createForm.thresholdDays", "alertRulesPage.createForm.capacityHint",
      "alertRulesPage.createForm.capacityOperatorWarning", "alertRulesPage.createForm.platformChannelsHint",
      "alertRulesPage.createForm.platformChannelsGranted", "alertRulesPage.value.days",
    ],
    itsm: [
      "itsmPage.action.edit", "itsmPage.action.markReceived", "itsmPage.action.resend", "itsmPage.backlog.blocked",
      "itsmPage.attention.title", "itsmPage.attention.body", "itsmPage.attention.listTitle", "itsmPage.attention.unknownConnection",
      "itsmPage.events.waitsOnEarlier", "itsmPage.edit.title", "itsmPage.edit.desc", "itsmPage.form.save", "itsmPage.form.updateError",
      "itsmPage.field.keepPlaceholder", "itsmPage.field.webhookUrlKeepHint", "itsmPage.field.webhookSecretKeepHint",
      "itsmPage.toast.updated", "itsmPage.toast.markedReceived", "itsmPage.toast.requeued", "itsmPage.toast.settleFailed",
    ],
    ticket: ["ticketsDetail.priorityLabel", "ticketsDetail.priorityHint", "ticketsDetail.priorityUpdated", "ticketsDetail.error.priorityFailed"],
    notification: [
      "notification.costBudgetExhausted.title", "notification.costBudgetExhausted.message",
      "notification.ticketAssigned.title", "notification.ticketAssigned.message",
      "notification.ticketStatusChanged.title", "notification.ticketStatusChanged.message",
      "notification.ticketCommented.title", "notification.ticketCommented.message",
    ],
    backups: [
      "backupsPage.create.queued", "backupsPage.create.queuedToast", "backupsPage.create.openTask",
      "backupsPage.restore.copyAll", "backupsPage.restore.copiedAll", "backupsPage.restore.copyAllHint",
    ],
    ops: ["backend.alert.testInAppNoRecipients"],
  } satisfies Record<keyof typeof dictionaries, string[]>;

  it.each(Object.keys(added) as Array<keyof typeof added>)("%s", (name) => {
    for (const key of added[name]) {
      expect(dictionaries[name].zh[key], `zh ${key}`).toBeTruthy();
      expect(dictionaries[name].en[key], `en ${key}`).toBeTruthy();
    }
    expect(Object.keys(dictionaries[name].zh).sort()).toEqual(Object.keys(dictionaries[name].en).sort());
  });
});
