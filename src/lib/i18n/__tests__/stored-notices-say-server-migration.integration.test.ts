// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localizeCommandLog } from "@/lib/command/execution-log-messages";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

/** Sentences stored as text are recognised by it: with a new word on the pages, the stored ones need it too. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("stored notices that called a server a node or a VPS (PostgreSQL)", () => {
  const id = `notices-${randomUUID()}`;
  const NOTICES: Array<[old: string, key: string]> = [
    ["命令已进入后台执行队列，可在任务中心查看节点状态。", "backend.command.enqueuedFromCreate"],
    ["Command entered the background execution queue; check node status in the task center.", "backend.command.enqueuedFromCreate"],
    ["执行前节点连接配置已变更，请核对目标后重新提交。", "backend.command.connectionChanged"],
  ];
  const PROGRESS = ["下载完成，正在传输到目标 VPS…", "Download completed, transferring to the target VPS…", "transfer to the target VPS failed"];
  const migrate = () => applyMigrationSql("20261223050000_stored_notices_say_server", {
    execution_logs: `"commandRequestId" = '${id}'`, download_tasks: `"id" LIKE '${id}%'`,
  });
  const stored = async () => ({
    notices: (await prisma.executionLog.findMany({ where: { commandRequestId: id }, orderBy: { id: "asc" } })).map((row) => row.summary),
    progress: (await prisma.downloadTask.findMany({ where: { id: { startsWith: id } }, orderBy: { id: "asc" } })).map((row) => row.progress),
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.commandRequest.create({ data: {
      id, title: id, command: "uptime", requesterId: id, initiatedByType: "USER", origin: "USER_UI", status: "COMPLETED",
      executionLogs: { create: NOTICES.map(([summary], index) => ({ id: `${id}-${index}`, summary })) },
    } });
    await prisma.server.create({ data: { id, name: id, host: "fixture.invalid", username: "x" } });
    for (const [index, progress] of PROGRESS.entries()) await prisma.downloadTask.create({ data: { id: `${id}-${index}`, serverId: id, url: "https://example.com/a.iso", status: "FAILED", targetPath: "/data", progress } });
  });
  afterAll(async () => {
    await prisma.downloadTask.deleteMany({ where: { id: { startsWith: id } } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.commandRequest.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("says them in either language again, and leaves what somebody else wrote", async () => {
    await migrate();

    const after = await stored();
    for (const [index, [, key]] of NOTICES.entries()) for (const locale of ["zh", "en"] as const) expect(localizeCommandLog(after.notices[index]!, locale)).toBe(t(key, locale));
    for (const sentence of after.progress.slice(0, 2)) for (const locale of ["zh", "en"] as const) expect(localizeStoredSentence(sentence!, locale)).toBe(t("backend.downloads.progress.transferring", locale));
    expect(after.progress[2]).toBe(PROGRESS[2]);
    expect(JSON.stringify(after.notices)).not.toMatch(/节点|node/);

    await migrate();
    expect(await stored()).toEqual(after);
  });
});
