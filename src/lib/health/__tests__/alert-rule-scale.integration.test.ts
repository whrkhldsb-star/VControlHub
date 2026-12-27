// @vitest-environment node
import { Client } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { configurationDigest, verifiedRulePage } from "@/lib/alert/channel-grants";
import { currentDeliveryChannels } from "@/lib/alert/delivery-intent";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { evaluateAlerts } from "../service-alerts";

const { probe, open } = vi.hoisted(() => ({
  probe: vi.fn(async () => ({ ok: false, probeStatus: "failed" })),
  open: vi.fn(async (_input: { ruleId: string; serverId: string; notifyChannels: string[]; evaluation: { version: string } }) => ({ fired: false })),
}));
vi.mock("@/lib/server/sample-probe", () => ({ probeBeforeSample: probe }));
vi.mock("@/lib/alert/incidents", () => ({
  openOrRefreshAlertIncident: open,
  escalateOverdueAlertIncidents: vi.fn(),
}));
vi.mock("@/lib/alert/recovery-delivery", () => ({ retryPendingRecoveries: vi.fn() }));

/** Count statements at the driver, including queries Prisma splits internally. */
async function countReads(run: () => Promise<unknown>) {
  const query = vi.spyOn(Client.prototype, "query");
  try {
    await run();
    const text = (input: string | { text: string }) => typeof input === "string" ? input : input.text;
    const tables = query.mock.calls.map(([input]) => /FROM "[^"]+"\."([^"]+)"/.exec(text(input))?.[1]);
    return (table: string) => tables.filter(name => name === table).length;
  } finally {
    query.mockRestore();
  }
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert evaluation over paged rules and servers (PostgreSQL)", () => {
  const teamId = "alert-scale";
  const serverId = (i: number) => `sample-${String(i).padStart(4, "0")}`;
  const rules = Array.from({ length: 405 }, (_, i) => ({
    id: `rule-${String(i).padStart(3, "0")}`, name: "Offline", teamId, enabled: true,
    metric: "server_offline", operator: "gte", threshold: 1, durationSeconds: 0, cooldownMinutes: 30, escalationMinutes: 30,
    notifyChannels: ["in_app", "telegram"], playbookIds: [], onCallUserIds: [], webhookUrl: null, silenceWindows: [],
    serverIds: [serverId(i)], excludedServerIds: [], matchState: { [serverId(i)]: new Date().toISOString() },
  }));
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.server.createMany({ data: Array.from({ length: 1_001 }, (_, i) => ({
      id: serverId(i), name: serverId(i), host: `${serverId(i)}.test`, username: "test", tags: [], teamId,
    })) });
    await prisma.alertRule.createMany({ data: rules });
    // A missing record, an unsigned record and a stale approval, one on each page.
    await prisma.setting.createMany({ data: rules.slice(1).map(rule => ({
      key: `alerts.platformChannels.${rule.id}`,
      value: configurationDigest(rule === rules[400] ? { ...rule, threshold: 0 } : rule),
      updatedBy: rule === rules[200] ? null : "admin",
    })) });
  });

  it("reads grants once per page and applies only signed approvals for the original configuration", async () => {
    const reads = await countReads(() => evaluateAlerts({ ruleWhere: { teamId } }));
    expect(reads("alert_rules")).toBe(3);
    expect(reads("settings")).toBe(3);
    expect(reads("servers")).toBe(6); // 405 probes in pages of 200, 1,001 ownership checks in pages of 500.
    expect(probe).toHaveBeenCalledTimes(405);
    expect(open.mock.calls.map(([input]) => [input.ruleId, input.serverId, input.notifyChannels, input.evaluation.version]))
      .toEqual(rules.map((rule, i) => [rule.id, serverId(i), i % 200 === 0 ? ["in_app"] : rule.notifyChannels, configurationDigest(rule)]));
  });

  it("skips the settings table for platform rules and customer-local channels", async () => {
    const local = [{ ...rules[0]!, teamId: null }, { ...rules[1]!, notifyChannels: ["in_app"] }];
    const reads = await countReads(async () => {
      expect((await verifiedRulePage(local)).map(rule => rule.notifyChannels)).toEqual([["in_app", "telegram"], ["in_app"]]);
    });
    expect(reads("settings")).toBe(0);
  });

  it("rechecks a grant revoked between evaluation and delivery inside the deciding transaction", async () => {
    const rule = rules[1]!;
    const [evaluated] = await verifiedRulePage([rule]);
    expect(evaluated!.notifyChannels).toEqual(rule.notifyChannels);
    const channels = await prisma.$transaction(async tx => {
      const key = `alerts.platformChannels.${rule.id}`;
      await tx.setting.update({ where: { key }, data: { updatedBy: null } });
      const result = await currentDeliveryChannels(tx, {
        ruleId: rule.id, serverId: rule.serverIds[0]!, teamId, metric: rule.metric,
        evaluation: { version: evaluated!.version, sampledAt: new Date() },
      });
      await tx.setting.update({ where: { key }, data: { updatedBy: "admin" } });
      return result;
    });
    expect(channels).toEqual(["in_app"]);
  });
});
