// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { recordChannelGrant } from "../channel-grants";
import { retryPendingRecoveries } from "../recovery-delivery";

const send = vi.hoisted(() => vi.fn(async () => ({ accepted: ["owner"], rejected: [] })));
vi.mock("@/lib/notification/platform-channels", () => ({ sendToPlatformChannel: send }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert recovery queue (PostgreSQL)", () => {
  beforeEach(() => {
    assertDisposableTestDatabase();
    send.mockReset();
  });

  const row = (ruleId: string, nextNotifyAt: Date) => ({
    id: randomUUID(), fingerprint: randomUUID(), ruleId, serverName: "fleet", metric: "cpu_usage",
    operator: "gte", threshold: 90, value: 10, title: "resolved", message: "recovered",
    status: "RESOLVED" as const, resolvedAt: new Date(nextNotifyAt.getTime() - 60_000),
    createdAt: new Date(nextNotifyAt.getTime() - 120_000),
    nextNotifyAt, notifyAttempts: 1, pendingNotifyChannels: ["email"],
  });

  it("delivers an eligible recovery once behind full pages of silent and obsolete targets", async () => {
    const muted = randomUUID(), active = randomUUID();
    const rules = [muted, active].map(id => ({
      id, name: id, metric: "cpu_usage", operator: "gte", threshold: 90, notifyChannels: ["email"],
      silenceWindows: id === muted ? ["00:00-00:00"] : [],
    }));
    await prisma.alertRule.createMany({ data: rules });
    const earlier = new Date(Date.now() - 3_600_000);
    const ready = row(active, new Date(Date.now() - 60_000));
    await prisma.alertIncident.createMany({ data: [
      ...Array.from({ length: 101 }, () => row(muted, earlier)),
      ...Array.from({ length: 101 }, () => ({ ...row(active, earlier), metric: "server_offline" })),
      ...Array.from({ length: 101 }, () => ({ ...row(active, earlier), serverId: randomUUID() })),
      ready,
    ] });
    const retry = () => retryPendingRecoveries({ rules });
    await prisma.alertRule.update({ where: { id: active }, data: { silenceWindows: ["00:00-00:00"] } });
    await retry();
    expect(send).not.toHaveBeenCalled();
    await prisma.alertRule.update({ where: { id: active }, data: { silenceWindows: [] } });
    await Promise.all([retry(), retry()]);
    expect(send).toHaveBeenCalledOnce();
    expect(await prisma.alertIncident.findUnique({ where: { id: ready.id } })).toMatchObject({
      nextNotifyAt: null, notifyAttempts: 2, pendingNotifyChannels: [],
    });
    expect(await prisma.alertIncident.count({ where: { ruleId: { in: [active, muted] }, notifyAttempts: 1, nextNotifyAt: earlier } })).toBe(303);
  });

  it("rechecks read grants and live targets while claiming each recovery after a slow channel", async () => {
    const teamId = randomUUID(), other = randomUUID(), userId = randomUUID();
    const session = { userId, currentTeamId: teamId, roles: [] };
    await prisma.team.createMany({ data: [teamId, other].map(id => ({ id, name: id, slug: id })) });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "unused" } });
    const rule = await prisma.alertRule.create({ data: {
      name: teamId, teamId, metric: "cpu_usage", operator: "gte", threshold: 90, notifyChannels: ["email"],
    } });
    await prisma.$transaction(tx => recordChannelGrant(tx, rule, userId));
    const revoked = randomUUID(), moved = randomUUID(), disabled = randomUUID();
    const hosts = [revoked, moved, disabled];
    await prisma.server.createMany({ data: hosts.map(id => ({ id, name: id, teamId, host: "192.0.2.1", username: "test" })) });
    const nextNotifyAt = new Date(Date.now() - 60_000);
    const first = row(rule.id, new Date(nextNotifyAt.getTime() - 60_000));
    await prisma.alertIncident.createMany({ data: [first, ...hosts.map(serverId => ({ ...row(rule.id, nextNotifyAt), serverId }))] });

    // The queue has already read the whole batch by the time the first notice is sent.
    send.mockImplementationOnce(async () => {
      await prisma.userServerAccess.create({ data: { userId, serverId: revoked, canRead: false } });
      await prisma.server.update({ where: { id: moved }, data: { teamId: other } });
      await prisma.server.update({ where: { id: disabled }, data: { enabled: false } });
      return { accepted: ["owner"], rejected: [] };
    });
    await retryPendingRecoveries({ rules: [rule], session, ruleTeamWhere: activeCustomerTeamWhere(session) });
    expect(send).toHaveBeenCalledOnce();
    const waiting = { ruleId: rule.id, serverId: { in: hosts }, nextNotifyAt, notifyAttempts: 1 };
    expect(await prisma.alertIncident.count({ where: waiting })).toBe(3);

    // The background worker can still serve the first host. The others are outside the rule now.
    await retryPendingRecoveries({ rules: [rule] });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await prisma.alertIncident.count({ where: waiting })).toBe(2);
    expect(await prisma.alertIncident.findFirst({ where: { ruleId: rule.id, serverId: revoked } })).toMatchObject({
      nextNotifyAt: null, notifyAttempts: 2, pendingNotifyChannels: [],
    });
  });
});
