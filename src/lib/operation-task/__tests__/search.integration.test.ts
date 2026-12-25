// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listOperationTaskResult } from "../service";

const reader = vi.hoisted(() => ({ locale: "zh" as "zh" | "en" }));
vi.mock("@/lib/i18n/server-locale-cookie", () => ({ getServerLocale: async () => reader.locale }));

describe.runIf(process.env.RUN_DATABASE_INTEGRATION_TESTS === "1")("searching the task centre", () => {
  const id = `search-${randomUUID()}`;
  const session = { userId: id, roles: ["admin" as const], currentTeamId: null };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.backupRecord.create({ data: { id: "backup", type: "DATABASE", typeV2: "DATABASE", status: "COMPLETED", filePath: "/backups/nightly.sql.gz", createdBy: id } });
    await prisma.job.createMany({ data: [["playbook", "playbook.run", "Run playbook nightly"], ["sla", "ticket.sla-escalate", "Ticket SLA escalation sweep"]].map(([name, type, title]) =>
      ({ id: name!, type: type!, title: title!, payload: {}, status: "FAILED" as const, createdBy: id, teamId: id })) });
    await prisma.job.createMany({ data: ["nas01", "nas02"].map(node => ({
      id: node, type: "storage.sftp-sync", title: "Drive", payload: {}, status: "RUNNING" as const, createdBy: id, teamId: id,
      progress: encodeStructuredMessage({ code: "backend.stored.progress.syncNode", params: { node } }),
    })) });
    await prisma.commandRequest.createMany({ data: [["deploy", "Deployment: web"], ["manual", "清理日志"]].map(([name, title]) =>
      ({ id: name!, title: title!, command: "uptime", teamId: id, requesterId: id, status: "COMPLETED" as const, origin: "USER_UI" as const, initiatedByType: "USER" as const })) });
  });

  const found = async (q: string, locale: "zh" | "en" = "zh") => {
    reader.locale = locale;
    return (await listOperationTaskResult({ limit: 50, q }, session)).tasks.map((task) => task.sourceId).sort();
  };

  it.each([
    ["数据库备份", ["backup"]],
    ["备份", ["backup"]],
    ["部署", ["deploy"]],
    ["工单 SLA", ["sla"]],
    ["清理日志", ["manual"]],
    ["后台作业", ["nas01", "nas02", "playbook", "sla"]],
    ["正在同步", ["nas01", "nas02"]],
    ["正在同步 nas01", ["nas01"]],
  ])("finds what the page calls %s", async (word, expected) => {
    expect(await found(word)).toEqual(expected);
  });

  it("finds nothing by what the page does not show", async () => {
    expect(await found("nightly.sql")).toEqual([]);
  });

  it("knows the words of the other language only for its readers", async () => {
    expect(await found("database backup", "en")).toEqual(["backup"]);
    expect(await found("数据库备份", "en")).toEqual([]);
    expect(await found("Syncing nas02", "en")).toEqual(["nas02"]);
  });
});
