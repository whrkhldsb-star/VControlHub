// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { localizeCommandLog } from "../execution-log-messages";

// The later one gives them the word every page uses for a managed machine.
const MIGRATIONS = ["20261222020800_command_enqueue_notices_without_the_ssh_channel", "20261223050000_stored_notices_say_server"];

/**
 * The queue notices of a command's journal are stored as rendered sentences and recognised by their text. They named
 * the SSH channel, also for commands that ran over an Agent; the migration gives stored notices the new wording, so
 * the requests page still says them in the reader's language.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("command enqueue notices without the SSH channel (PostgreSQL)", () => {
  const id = `w5b-notices-${randomUUID()}`;
  const OLD = [
    "命令已进入后台 SSH 执行队列，可在任务中心查看节点状态。",
    "Command entered the background SSH execution queue; check node status in the task center.",
    "审批已通过，任务已进入后台 SSH 执行队列。",
    "Approval passed; the task entered the background SSH execution queue.",
  ];
  const KEYS = ["backend.command.enqueuedFromCreate", "backend.command.enqueuedFromCreate", "backend.command.enqueuedFromApproval", "backend.command.enqueuedFromApproval"];
  const OTHER = ["host: connect ECONNREFUSED", "命令已进入后台 SSH 执行队列，可在任务中心查看节点状态。 "];
  const migrate = async () => { for (const name of MIGRATIONS) await applyMigrationSql(name, { execution_logs: `"commandRequestId" = '${id}'`, download_tasks: "false" }); };
  const summaries = async () => (await prisma.executionLog.findMany({ where: { commandRequestId: id }, orderBy: { id: "asc" } })).map((row) => row.summary);

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.commandRequest.create({ data: {
      id, title: id, command: "uptime", requesterId: id, initiatedByType: "USER", origin: "USER_UI", status: "COMPLETED",
      executionLogs: { create: [...OLD, ...OTHER].map((summary, index) => ({ id: `${id}-${index}`, summary })) },
    } });
  });
  afterAll(async () => {
    await prisma.commandRequest.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("gives stored notices the new wording of their language, which the page says in the reader's", async () => {
    await migrate();

    const after = await summaries();
    for (const [index, key] of KEYS.entries()) {
      expect(after[index]).toBe(t(key, index % 2 === 0 ? "zh" : "en"));
      for (const locale of ["zh", "en"] as const) expect(localizeCommandLog(after[index]!, locale)).toBe(t(key, locale));
    }
    expect(after.slice(OLD.length)).toEqual(OTHER);

    await migrate();
    expect(await summaries()).toEqual(after);
  });
});
