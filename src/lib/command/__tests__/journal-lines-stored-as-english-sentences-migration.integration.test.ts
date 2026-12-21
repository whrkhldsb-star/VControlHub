// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { localizeCommandLog } from "../execution-log-messages";

const MIGRATION = "20261222020700_command_journal_lines_stored_as_english_sentences";

/** How the hub read a journal line that held only the English sentence, before the migration converted them. */
const SENTENCES: Array<[RegExp, string, ...string[]]> = [
  [/^Approved endpoint (.+@.+:\d+)$/, "requestsPage.log.endpoint", "endpoint"],
  [/^Command completed on (.+ \(.+:\d+\)) with exit code (\d+)\.$/, "requestsPage.log.completed", "target", "exitCode"],
  [/^Command failed on (.+ \(.+:\d+\)) with exit code (-?\d+)\.$/, "requestsPage.log.failed", "target", "exitCode"],
  [/^Command on (.+) was cancelled by the operator\.$/, "requestsPage.log.cancelled", "target"],
  [/^Command on (.+) was stopped by the platform: its cancellation state could not be read from the database\. The remote process may still be running\.$/, "requestsPage.log.stopped", "target"],
  [/^Agent execution on (.+)\.$/, "requestsPage.log.agent", "target"],
  [/^Agent unavailable on (.+); falling back to direct SSH\.$/, "requestsPage.log.fallback", "target"],
  [/^Agent unavailable on (.+); Windows nodes have no SSH fallback channel\.$/, "requestsPage.log.windows", "target"],
  [/^Command executor threw on (.+ \(.+:\d+\)): (.+)$/, "requestsPage.log.targetError", "target", "error"],
  [/^Skipped SSH for (.+): target\/request already terminal \(.+\)\.$/, "requestsPage.log.terminal", "target"],
  [/^Background SSH execution stopped because the operator cancelled the command request\.$/, "requestsPage.log.stoppedByOperator"],
  [/^Background SSH execution completed (\d+)\/(\d+) targets\.$/, "requestsPage.log.all", "completed", "total"],
  [/^Background SSH execution only completed (\d+)\/(\d+) targets; please check failed node logs\.$/, "requestsPage.log.partial", "completed", "total"],
  [/^Background SSH execution failed; (\d+) targets all incomplete\.$/, "requestsPage.log.none", "total"],
  [/^Background SSH execution found no executable targets\.$/, "requestsPage.log.empty"],
  [/^Command background executor failed: (.+)$/, "requestsPage.log.executorError", "error"],
  [/^Background rollout halted \((\w+)\): completed (\d+)\/(\d+) targets, skipped (\d+) queued target\(s\)\.$/, "requestsPage.log.halted", "reason", "completed", "total", "skipped"],
  [/^Rollout halted \((\w+)\); skipped (\d+) unreserved queued target\(s\)\.$/, "requestsPage.log.skipped", "reason", "skipped"],
  [/^Command cancellation requested by .+; signalled (\d+) local transports; awaiting executor acknowledgement for running targets\.$/, "requestsPage.log.cancelling", "count"],
  [/^Approved but not-yet-running command detected: maintenance worker .+ has re-claimed it and placed it in the background SSH execution queue\.$/, "requestsPage.log.requeued"],
  [/^Stale executor .+ fenced at epoch \d+; resuming (\d+) queued target\(s\)\.$/, "requestsPage.log.resuming", "count"],
  [/^Stale RUNNING command recovered at epoch \d+ \(previous executor .+\): settled as (\w+) \((\w+)\)\.$/, "requestsPage.log.recoveredHalt", "status", "reason"],
  [/^Stale RUNNING command recovered at epoch \d+ \(previous executor .+\): settled as (\w+)\.$/, "requestsPage.log.recovered", "status"],
  [/^Stale RUNNING command detected: background executor .+; automatically archived as (\w+) based on target status\.$/, "requestsPage.log.archived", "status"],
  [/^Stale RUNNING command detected: background executor .+, likely lost during service restart; automatically recovered to FAILED to avoid the task center being stuck long-term\.$/, "requestsPage.log.lost"],
];

function readAsBefore(summary: string) {
  for (const [pattern, code, ...names] of SENTENCES) {
    const match = pattern.exec(summary);
    if (match) return { code, params: Object.fromEntries(names.map((name, i) => [name, match[i + 1]!])) };
  }
  return null;
}

const LINES = [
  "Approved endpoint deploy@127.0.0.1:22",
  "Command completed on 北京钥匙机 (127.0.0.1:22) with exit code 0.",
  "Command completed on a (b:1) with exit code 5. x (c:2) with exit code 0.",
  "Command failed on db (10.0.0.2:2222) with exit code -1.",
  "Command failed on db (10.0.0.2:22) with exit code ٣.",
  "Command on web-1 was cancelled by the operator.",
  "Command on web-1 was stopped by the platform: its cancellation state could not be read from the database. The remote process may still be running.",
  "Agent execution on web-1.",
  "Agent unavailable on web-1; falling back to direct SSH.",
  "Agent unavailable on win-1; Windows nodes have no SSH fallback channel.",
  "Command executor threw on db (10.0.0.2:22): connect (10.0.0.3:22): refused",
  "Skipped SSH for web-1: target/request already terminal (CANCELLED).",
  "Background SSH execution stopped because the operator cancelled the command request.",
  "Background SSH execution completed 1/1 targets.",
  "Background SSH execution only completed 2/3 targets; please check failed node logs.",
  "Background SSH execution failed; 3 targets all incomplete.",
  "Background SSH execution found no executable targets.",
  "Command background executor failed: lease lost",
  "Background rollout halted (CANARY_FAILED): completed 1/4 targets, skipped 3 queued target(s).",
  "Rollout halted (FAILURE_THRESHOLD); skipped 2 unreserved queued target(s).",
  "Command cancellation requested by alice; signalled 2 local transports; awaiting executor acknowledgement for running targets.",
  "Approved but not-yet-running command detected: maintenance worker host:command:1 has re-claimed it and placed it in the background SSH execution queue.",
  "Stale executor host:1 fenced at epoch 3; resuming 2 queued target(s).",
  "Stale RUNNING command recovered at epoch 2 (previous executor worker-1): settled as FAILED (OUTCOME_UNKNOWN).",
  "Stale RUNNING command recovered at epoch 2 (previous executor worker-1): settled as FAILED.",
  "Stale RUNNING command detected: background executor worker-1; automatically archived as COMPLETED based on target status.",
  "Stale RUNNING command detected: background executor worker-1, likely lost during service restart; automatically recovered to FAILED to avoid the task center being stuck long-term.",
  // Never read as a sentence: line breaks, other text, a different case, an already converted line.
  "Agent execution on web-1.\nAgent execution on web-2.",
  "Command background executor failed: lease\rlost",
  "Command background executor failed: lease\u2028lost",
  "Agent execution on web-1. ",
  "background SSH execution found no executable targets.",
  "host: connect ECONNREFUSED",
  "vch:msg:1:{\"code\":\"requestsPage.log.agent\",\"params\":{\"target\":\"web-1\"}}",
];

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("command journal lines stored as English sentences (PostgreSQL)", () => {
  const id = `w5b-journal-${randomUUID()}`;
  const migrate = () => applyMigrationSql(MIGRATION, { execution_logs: `"commandRequestId" = '${id}'` });
  const stored = async () => new Map((await prisma.executionLog.findMany({ where: { commandRequestId: id } })).map((row) => [row.id, row.summary]));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id, username: id, passwordHash: "fixture" } });
    await prisma.commandRequest.create({ data: {
      id, title: id, command: "uptime", requesterId: id, initiatedByType: "USER", origin: "USER_UI", status: "COMPLETED",
      executionLogs: { create: LINES.map((summary, index) => ({ id: `${id}-${index}`, summary })) },
    } });
  });
  afterAll(async () => {
    await prisma.commandRequest.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("stores each recognised line as the code and parameters it was read as, and leaves every other line as it is", async () => {
    await migrate();

    const after = await stored();
    for (const [index, line] of LINES.entries()) {
      const summary = after.get(`${id}-${index}`)!;
      const before = line.startsWith("vch:msg:1:") ? null : readAsBefore(line);
      if (before) expect(decodeStructuredMessage(summary), line).toEqual(before);
      else expect(summary, line).toBe(line);
    }
    expect(localizeCommandLog(after.get(`${id}-1`)!, "zh")).toBe("北京钥匙机 (127.0.0.1:22) 上的命令执行成功，退出码 0。");
    expect(localizeCommandLog(after.get(`${id}-10`)!, "en")).toContain("db (10.0.0.2:22): connect (10.0.0.3:22)");

    await migrate();
    expect(await stored()).toEqual(after);
  });
});
