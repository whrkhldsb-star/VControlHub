// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { remediationEvidence, remediationJobs } from "@/lib/operation-task/service";
import { openOrRefreshAlertIncident } from "../incidents";
import { createAlertRule, ensureDefaultAlertRules, listAlertRuleOptions, toggleAlertRule, updateAlertRule } from "../service";
import { verifiedRuleChannels } from "../channel-grants";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const { failEnqueue } = vi.hoisted(() => ({ failEnqueue: { once: false } }));
vi.mock("@/lib/job/service", async (original) => {
  const service = await original<typeof import("@/lib/job/service")>();
  return {
    ...service,
    enqueueJob: async (...args: Parameters<typeof service.enqueueJob>) => {
      const job = await service.enqueueJob(...args);
      if (failEnqueue.once) { failEnqueue.once = false; throw new Error("injected after enqueue"); }
      return job;
    },
  };
});

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("alert transactions and platform-channel grants (PostgreSQL)", () => {
  const prefix = "alert-tx-" + randomUUID();
  const teamId = prefix + "-customer";
  const defaultsTeam = prefix + "-defaults";
  const playbookId = prefix + "-book";
  const serverId = prefix + "-server";
  const ruleId = prefix + "-rule";
  const owner = prefix + "-owner";
  const admin = { userId: owner, roles: ["admin" as const], currentTeamId: teamId };
  const all = { ...admin, currentTeamId: null };
  const customer = { ...admin, userId: prefix + "-operator", roles: ["operator" as const] };
  const marker = "alerts.defaultRulesSeeded:" + defaultsTeam;
  const collision = "starter-" + createHash("sha256").update(JSON.stringify([defaultsTeam, "mem_usage"])).digest("hex");
  const config = { name: prefix, metric: "cpu_usage", threshold: 90, operator: "gte" };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [teamId, defaultsTeam].map((id) => ({ id, slug: id, name: id })) });
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "unused" } });
    // Somebody of the customer's own to tell: without one, the platform's rules would stand in for its starter pack.
    await prisma.identityTemplate.create({ data: { id: prefix, name: prefix, permissions: ["notification:manage"] } });
    await prisma.user.create({ data: { id: prefix + "-manager", username: prefix + "-manager", passwordHash: "unused",
      teamMembership: { create: { teamId: defaultsTeam, identityTemplateId: prefix } } } });
    await prisma.server.create({ data: { id: serverId, teamId, name: serverId, host: "fixture.test", username: "test" } });
    await prisma.playbook.create({ data: {
      id: playbookId, name: playbookId, teamId, createdById: owner, triggerType: "metric", triggerConfig: {}, chainRetry: 2,
      steps: [{ id: "notify", name: "notify", type: "send_notification", config: { recipientUserId: owner, subject: "alert", body: "alert" } }],
    } });
    await prisma.alertRule.create({ data: { ...config, id: ruleId, teamId, playbookIds: [playbookId, playbookId] } });
  });

  it("loads only permitted picker fields and customer records", async () => {
    const options = await listAlertRuleOptions(all);
    expect(options).toEqual({
      servers: [{ id: serverId, name: serverId, teamId }],
      playbooks: [{ id: playbookId, name: playbookId, teamId, enabled: expect.any(Boolean) }],
    });
    expect(await listAlertRuleOptions({ ...customer, permissions: ["server:read"] })).toEqual({ servers: options.servers, playbooks: [] });
    expect(await listAlertRuleOptions({ ...admin, currentTeamId: defaultsTeam })).toEqual({ servers: [], playbooks: [] });
  });

  it("accepts only eligible on-call accounts when creating or editing a customer rule", async () => {
    const wrongCustomer = [prefix + "-manager"];
    const local = prefix + "-local";
    await prisma.user.create({ data: { id: local, username: local, passwordHash: "unused",
      teamMembership: { create: { teamId, identityTemplateId: prefix } } } });
    const role = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Administrator" }, update: {} });
    const officer = prefix + "-platform";
    await prisma.user.create({ data: { id: officer, username: officer, passwordHash: "unused", roles: { create: { roleId: role.id } } } });
    await expect(createAlertRule({ ...config, onCallUserIds: wrongCustomer }, admin)).rejects.toMatchObject({ status: 400 });
    const platform = await prisma.alertRule.create({ data: config });
    await expect(updateAlertRule(platform.id, { onCallUserIds: [local] }, all)).rejects.toMatchObject({ status: 400 });
    const rule = await createAlertRule({ ...config, onCallUserIds: [officer] }, admin);
    await expect(updateAlertRule(rule.id, { onCallUserIds: wrongCustomer }, all)).rejects.toMatchObject({ status: 400 });
    await expect(updateAlertRule(rule.id, { onCallUserIds: [officer, local] }, customer)).resolves.toMatchObject({ onCallUserIds: [officer, local] });
    await updateAlertRule(rule.id, { onCallUserIds: [] }, customer);
    await expect(updateAlertRule(rule.id, { onCallUserIds: [officer] }, customer)).rejects.toMatchObject({ status: 400 });
    await expect(updateAlertRule(rule.id, { onCallUserIds: [officer, local] }, all)).resolves.toMatchObject({ onCallUserIds: [officer, local] });
  });

  it("rolls back the opening and job together, then queues once per binding and opening under concurrent retries", async () => {
    const fire = () => openOrRefreshAlertIncident({
      ...config, ruleId, ruleName: config.name, serverId, serverName: serverId, teamId,
      value: 95, title: "CPU high", message: "CPU high", notifyChannels: [], playbookIds: [playbookId, playbookId],
    });
    failEnqueue.once = true;
    await expect(fire()).rejects.toThrow("injected after enqueue");
    expect(await prisma.alertIncident.count({ where: { ruleId } })).toBe(0);
    expect(await prisma.playbookRun.count({ where: { playbookId } })).toBe(0);
    expect(await prisma.job.count({ where: { teamId } })).toBe(0);

    const first = await Promise.all([fire(), fire()]);
    expect(first.filter((result) => result.fired)).toHaveLength(1);
    const run = await prisma.playbookRun.findFirstOrThrow({ where: { playbookId } });
    expect(await remediationEvidence(run.jobId!, admin)).toMatchObject({
      trigger: { value: 95, threshold: 90 }, incidentStatus: "OPEN", commands: [], verification: null,
    });
    await prisma.alertIncident.updateMany({ where: { ruleId }, data: { status: "RESOLVED", resolvedAt: new Date() } });
    const reopened = await Promise.all([fire(), fire()]);
    expect(reopened.filter((result) => result.fired)).toHaveLength(1);
    expect(await remediationEvidence(run.jobId!, admin)).toBeNull();
    const opening = await prisma.alertIncident.findFirstOrThrow({ where: { ruleId } });
    const jobs = (await remediationJobs([opening], admin)).get(opening.id);
    expect(jobs).toHaveLength(1);
    expect(jobs?.[0]?.jobId).not.toBe(run.jobId);
    expect((await remediationJobs([opening], customer)).size).toBe(0);
    const runs = await prisma.playbookRun.findMany({ where: { playbookId } });
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((run) => run.triggerKey)).size).toBe(2);
    for (const run of runs) {
      expect(run.executionState).toMatchObject({ schemaVersion: 2, actorId: owner, chainRetry: 2, sourceRuleTeamId: teamId });
      expect(await prisma.job.findUniqueOrThrow({ where: { id: run.jobId! } })).toMatchObject({ maxAttempts: 3, createdBy: owner });
    }
  });

  it("shows each dispatch and its review, and only verifies a prompt, measurable follow-up for the visible host", async () => {
    const rule = await prisma.alertRule.create({ data: {
      ...config, name: "Disk usage", metric: "disk_usage", teamId, playbookIds: [playbookId],
    } });
    const opened = await openOrRefreshAlertIncident({
      ...config, ruleId: rule.id, ruleName: rule.name, serverId, serverName: serverId, teamId, metric: rule.metric,
      value: 97, title: "disk", message: "disk", notifyChannels: [], playbookIds: [playbookId],
    });
    const run = await prisma.playbookRun.findFirstOrThrow({ where: { triggerKey: { startsWith: `alert:${opened.incidentId}:` } } });
    const completedAt = new Date(Date.now() - 90_000);
    await prisma.playbookRun.update({ where: { id: run.id }, data: { status: "completed", completedAt } });
    for (const attempt of [0, 1]) {
      await prisma.commandRequest.create({ data: {
        teamId, requesterId: owner, title: "private", command: "private", status: attempt ? "COMPLETED" : "FAILED",
        initiatedByType: "USER", origin: "PLAYBOOK", idempotencyKey: `playbook:${run.id}:step:clean:a${attempt}`,
        approvals: { create: { approved: true, approverId: owner, comment: "private" } },
        targets: { create: { serverId, status: "COMPLETED", stdout: "private" } },
      } });
    }
    const sample = await prisma.metricSnapshot.create({ data: {
      serverId, teamId, diskUsage: 70, observedAt: new Date(completedAt.getTime() + 30_000), intervalSeconds: 30,
    } });
    await prisma.metricSnapshot.create({ data: {
      serverId, teamId, diskUsage: 98, createdAt: new Date(completedAt.getTime() + 10_000),
      observedAt: new Date(completedAt.getTime() - 1), intervalSeconds: 30,
    } });
    const visible = await remediationEvidence(run.jobId!, admin);
    expect(visible?.verification).toMatchObject({ stillTriggered: false, value: 70 });
    expect(visible?.commands).toHaveLength(2);
    expect(visible?.commands[0]?.review).toMatchObject({ by: owner, approved: true });
    expect(JSON.stringify(visible)).not.toContain("private");
    expect(await remediationEvidence(run.jobId!, { ...admin, currentTeamId: defaultsTeam })).toBeNull();
    expect(await remediationEvidence(run.jobId!, { ...customer, permissions: ["server:read"] })).toBeNull();
    expect(await remediationEvidence(run.jobId!, {
      ...customer, permissions: ["task:read", "playbook:read", "notification:manage", "server:read"],
    })).toMatchObject({ commands: [] });
    await prisma.metricSnapshot.update({ where: { id: sample.id }, data: { diskUsage: 90 } });
    expect((await remediationEvidence(run.jobId!, admin))?.verification?.stillTriggered).toBe(true);
    await prisma.metricSnapshot.update({ where: { id: sample.id }, data: { isOnline: false, diskUsage: 0 } });
    expect((await remediationEvidence(run.jobId!, admin))?.verification).toBeNull();
    await prisma.metricSnapshot.update({ where: { id: sample.id }, data: { isOnline: true, observedAt: new Date() } });
    expect((await remediationEvidence(run.jobId!, admin))?.verification).toBeNull();
  });

  it("keeps no partial starter pack or marker on failure and installs exactly one pack on concurrent retry", async () => {
    // A real unique-key conflict on the third insert interrupts the transaction.
    await prisma.alertRule.create({ data: { ...config, id: collision } });
    const seed = () => ensureDefaultAlertRules({ ...customer, currentTeamId: defaultsTeam });
    await expect(seed()).rejects.toMatchObject({ code: "P2002" });
    expect(await prisma.alertRule.count({ where: { teamId: defaultsTeam } })).toBe(0);
    expect(await prisma.setting.findUnique({ where: { key: marker } })).toBeNull();
    await prisma.alertRule.delete({ where: { id: collision } });
    expect((await Promise.all([seed(), seed(), seed()])).map((x) => x.created).sort()).toEqual([0, 0, 5]);
    expect(await prisma.alertRule.count({ where: { teamId: defaultsTeam } })).toBe(5);
    expect(await prisma.setting.findUnique({ where: { key: marker } })).toMatchObject({ value: "true" });
    await prisma.alertRule.deleteMany({ where: { teamId: defaultsTeam } });
    expect((await seed()).created).toBe(0);
    const install = () => ensureDefaultAlertRules({ ...customer, currentTeamId: defaultsTeam }, undefined, "manual");
    expect((await Promise.all([install(), install()])).map(x => x.created).sort()).toEqual([0, 5]);
  });

  it("requires approval of the effective platform channels and invalidates a changed or imported configuration", async () => {
    const channels = ["in_app", "email"];
    const rule = await createAlertRule({ ...config, notifyChannels: channels }, admin);
    expect(await verifiedRuleChannels(rule)).toEqual(channels);
    expect(await prisma.setting.findUnique({ where: { key: "alerts.platformChannels." + rule.id } })).toMatchObject({ updatedBy: owner });
    const renamed = await updateAlertRule(rule.id, { name: "unapproved" }, customer);
    expect(renamed).toMatchObject({ name: "unapproved", notifyChannels: channels });
    expect(await verifiedRuleChannels(renamed)).toEqual(["in_app"]);
    await updateAlertRule(rule.id, { enabled: false }, customer);
    const reenabled = await toggleAlertRule(rule.id, customer);
    expect(reenabled).toMatchObject({ enabled: true, notifyChannels: channels });
    expect(await verifiedRuleChannels(reenabled)).toEqual(["in_app"]);

    const expanded = [...channels, "telegram"];
    await expect(updateAlertRule(rule.id, { notifyChannels: expanded }, customer)).rejects.toMatchObject({ status: 400 });
    const imported = await prisma.alertRule.update({ where: { id: rule.id }, data: { name: "imported", notifyChannels: expanded } });
    expect(await verifiedRuleChannels(imported)).toEqual(["in_app"]);
    const approved = await updateAlertRule(rule.id, { name: "reviewed" }, admin);
    expect(await verifiedRuleChannels(approved)).toEqual(expanded);
  });
});
