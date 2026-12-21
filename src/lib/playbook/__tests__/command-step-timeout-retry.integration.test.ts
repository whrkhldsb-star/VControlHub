// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A command step that times out cancels its request and may issue the command again only when its own cancellation
 * won and every target confirmed the stop without completing. The cancellation and the reissue check run for real
 * against PostgreSQL; only creating a request and the executor's acknowledgement are stood in for.
 */
const runIntegration = vi.hoisted(() => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1");
type Acknowledgement = "stopped" | "one-completed" | "unconfirmed";
const harness = vi.hoisted(() => ({
  fault: "",
  created: [] as string[],
  /** Runs just before the step's own cancellation, e.g. an operator cancelling first. */
  beforeTimeoutCancel: undefined as undefined | ((commandRequestId: string) => Promise<void>),
  /** How the targets end once the stop reaches them. */
  acknowledgement: "stopped" as Acknowledgement,
}));

vi.mock("@/lib/db", async original => {
  const db = await original<typeof import("@/lib/db")>();
  if (!runIntegration) return db;
  return { ...db, prisma: db.prisma.$extends({ query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (model === harness.fault && operation === "create") throw new Error("injected write failure");
        return query(args);
      },
    },
  } }) };
});
vi.mock("@/lib/job/events", () => ({ recordJobEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandResult: vi.fn(async () => {}), createNotification: vi.fn() }));
vi.mock("@/lib/command/service", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/command/service")>();
  return {
    ...actual,
    // The first attempt is a request already running on its targets; a later attempt completes at once.
    createCommandRequest: async (input: { title: string; command: string; requesterId: string; teamId: string | null; idempotencyKey: string; serverIds: string[] }) => {
      const { prisma } = await import("@/lib/db");
      const status = harness.created.length === 0 ? "RUNNING" : "COMPLETED";
      const row = await prisma.commandRequest.create({ data: {
        title: input.title, command: input.command, requesterId: input.requesterId, teamId: input.teamId,
        idempotencyKey: input.idempotencyKey, origin: "PLAYBOOK", initiatedByType: "USER", status,
        targets: { create: input.serverIds.map(serverId => ({ serverId, status })) },
      } });
      harness.created.push(row.id);
      return { id: row.id };
    },
    cancelCommandRequest: async (input: Parameters<typeof actual.cancelCommandRequest>[0]) => {
      await harness.beforeTimeoutCancel?.(input.commandRequestId);
      try {
        return await actual.cancelCommandRequest(input);
      } finally {
        harness.fault = "";
        await acknowledge(input.commandRequestId, harness.acknowledgement);
      }
    },
  };
});

import { prisma } from "@/lib/db";
import { cancelCommandRequest } from "@/lib/command/request-cancellation";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { executePlaybookChain } from "../executor";
import type { PlaybookStep } from "../types";

/** What the executor writes once the stop reaches the targets, then its settlement of the request. */
async function acknowledge(commandRequestId: string, how: Acknowledgement) {
  const targets = await prisma.commandTarget.findMany({ where: { commandRequestId }, orderBy: { serverId: "asc" } });
  for (const [index, target] of targets.entries()) {
    const ended = how === "one-completed" && index === 0 ? { status: "COMPLETED" as const, exitCode: 0 }
      : how === "unconfirmed" && index === 0 ? { status: "FAILED" as const, exitCode: 255, outcomeUnknown: true }
      : { status: "CANCELLED" as const, exitCode: 130 };
    await prisma.commandTarget.updateMany({ where: { id: target.id, status: "CANCELLING" }, data: { ...ended, finishedAt: new Date() } });
  }
  await prisma.commandRequest.updateMany({
    where: { id: commandRequestId, status: "CANCELLING" },
    data: { status: how === "unconfirmed" ? "FAILED" : "CANCELLED", workerId: null, workerHeartbeatAt: null },
  });
}

describe.runIf(runIntegration)("a timed-out command step issues its command again only after its own clean cancellation", () => {
  const id = "w3cancel-" + randomUUID();
  const servers = [`${id}-a`, `${id}-b`];
  const step: PlaybookStep = {
    id: "restart", name: "w3cancel restart", type: "run_command",
    config: { command: "systemctl restart app", serverIds: servers }, retry: 1, timeoutSec: 1,
  };
  let playbookId = "";
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    for (const server of servers) {
      await prisma.server.create({ data: { id: server, teamId: id, host: "fixture.invalid", name: server, username: "fixture", tags: [] } });
    }
    playbookId = (await prisma.playbook.create({ data: {
      name: id, triggerType: "cron", triggerConfig: { expression: "0 3 * * *" }, steps: [step], teamId: id, createdById: id,
    } })).id;
  });
  afterAll(async () => {
    harness.fault = "";
    await prisma.playbook.deleteMany({ where: { teamId: id } });
    await prisma.commandRequest.deleteMany({ where: { requesterId: id } });
    await prisma.server.deleteMany({ where: { id: { in: servers } } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });
  beforeEach(() => {
    Object.assign(harness, { fault: "", created: [], beforeTimeoutCancel: undefined, acknowledgement: "stopped" });
  });

  async function run() {
    const runId = (await prisma.playbookRun.create({ data: { playbookId, status: "running", teamId: id, createdById: id } })).id;
    const { results } = await executePlaybookChain({ playbook: { id: playbookId, steps: [step] }, runId, dryRun: false, requesterId: id, teamId: id });
    const first = await prisma.commandRequest.findUniqueOrThrow({ where: { id: harness.created[0]! }, include: { executionLogs: true } });
    return { result: results[0]!, first };
  }

  it("[ARCH-3] issues the command again after its own timeout won and every target confirmed the stop", async () => {
    const { result, first } = await run();
    expect(harness.created).toHaveLength(2);
    expect(result).toMatchObject({ status: "ok", commandRequestId: harness.created[1] });
    expect(first).toMatchObject({ status: "CANCELLED", cancellationSource: "TIMEOUT" });
  }, 30_000);

  it("[ARCH-3] still recognises its own timeout when the journal line after the commit was never written", async () => {
    harness.beforeTimeoutCancel = async () => { harness.fault = "ExecutionLog"; };
    const { result, first } = await run();
    expect(first).toMatchObject({ status: "CANCELLED", cancellationSource: "TIMEOUT", executionLogs: [] });
    expect(harness.created).toHaveLength(2);
    expect(result).toMatchObject({ status: "ok", commandRequestId: harness.created[1] });
  }, 30_000);

  it("[ARCH-3] stops the chain when an operator's cancellation won the race with the timeout", async () => {
    harness.beforeTimeoutCancel = async commandRequestId => {
      await cancelCommandRequest({ commandRequestId, actorId: id, reason: "w3cancel operator" });
    };
    const { result, first } = await run();
    expect(first).toMatchObject({ status: "CANCELLED", cancellationSource: "OPERATOR" });
    // One cancellation journal line: the operator's, whose win the source records.
    expect(first.executionLogs.map(log => log.summary)).toEqual([expect.stringContaining("requestsPage.log.cancelling")]);
    expect(harness.created).toHaveLength(1);
    expect(result).toMatchObject({ status: "failed", summaryCode: "command_cancelled", error: expect.stringMatching(/was cancelled; not retrying/) });
  }, 30_000);

  it("[ARCH-3] stops the chain when a target completed before its timeout's cancellation reached it", async () => {
    harness.acknowledgement = "one-completed";
    const { result, first } = await run();
    expect(first).toMatchObject({ status: "CANCELLED", cancellationSource: "TIMEOUT" });
    expect(harness.created).toHaveLength(1);
    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(/already completed on a target/) });
  }, 30_000);

  it("[ARCH-3] stops the chain when a target never confirmed that it stopped", async () => {
    harness.acknowledgement = "unconfirmed";
    const { result, first } = await run();
    expect(first).toMatchObject({ status: "FAILED", cancellationSource: "TIMEOUT" });
    expect(harness.created).toHaveLength(1);
    expect(result).toMatchObject({ status: "failed", outcomeUnknown: true, error: expect.stringMatching(/could not confirm the remote process stopped/) });
  }, 30_000);
});
