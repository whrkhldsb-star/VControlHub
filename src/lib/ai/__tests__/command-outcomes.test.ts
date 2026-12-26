// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import "@/lib/composition/command-outcomes";

const hooks = vi.hoisted(() => ({
  loaded: new Set<string>(),
  project: vi.fn(async () => true),
  announce: vi.fn(async () => ({ announced: 0 })),
  recover: vi.fn(async () => ({ recovered: 2 })),
  scheduled: vi.fn(async () => undefined),
  deployment: vi.fn(async () => undefined),
  missedDeployments: vi.fn(async () => ({ recovered: 1 })),
}));
vi.mock("../hosted-outcome", () => ({ projectCommandOutcomeToHostedAction: hooks.project }));
vi.mock("../waiting-cards", () => ({ announceWaitingCards: hooks.announce }));
vi.mock("../hosted-artifacts", () => ({ recoverInterruptedHostedActions: hooks.recover }));
vi.mock("@/lib/scheduled-task/service", () => {
  hooks.loaded.add("scheduled-task");
  return { recordScheduledRunOutcome: hooks.scheduled };
});
vi.mock("@/lib/deployment/service", () => {
  hooks.loaded.add("deployment");
  return { settleDeploymentRunsOfCommand: hooks.deployment, settleDeploymentRunsOfEndedCommands: hooks.missedDeployments };
});

const loadedAtBoot = [...hooks.loaded];
beforeEach(() => vi.clearAllMocks());

it("tells every submitter that a command ended, also in a process that starts no workers", async () => {
  expect(loadedAtBoot).toEqual([]);
  // Route bundles may have their own module instance in the same process.
  vi.resetModules();
  const { reportCommandOutcome, recoverCommandOutcomes } = await import("@/lib/command/outcome-hooks");
  await reportCommandOutcome("request-1");
  for (const handler of [hooks.project, hooks.scheduled, hooks.deployment]) expect(handler).toHaveBeenCalledExactlyOnceWith("request-1");
  await expect(recoverCommandOutcomes()).resolves.toEqual([
    { submitter: "ai", recovered: 2 },
    { submitter: "deployment", recovered: 1 },
  ]);
  expect(hooks.announce).toHaveBeenCalledOnce();
  expect(hooks.recover).toHaveBeenCalledOnce();
});

it("continues notifying submitters and catching up after another handler fails", async () => {
  const { reportCommandOutcome, recoverCommandOutcomes } = await import("@/lib/command/outcome-hooks");
  hooks.scheduled.mockRejectedValueOnce(new Error("recording failed"));
  hooks.recover.mockRejectedValueOnce(new Error("AI recovery failed"));
  await reportCommandOutcome("request-2");
  expect(hooks.deployment).toHaveBeenCalledExactlyOnceWith("request-2");
  await expect(recoverCommandOutcomes()).resolves.toEqual([{ submitter: "deployment", recovered: 1 }]);
  await reportCommandOutcome("request-2");
  expect(hooks.scheduled).toHaveBeenCalledTimes(2);
  await expect(recoverCommandOutcomes()).resolves.toContainEqual({ submitter: "ai", recovered: 2 });
});
