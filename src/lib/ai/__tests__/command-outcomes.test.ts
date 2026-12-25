// @vitest-environment node
import { expect, it, vi } from "vitest";
import "@/lib/composition/worker-registry";

const hooks = vi.hoisted(() => ({
  project: vi.fn(async () => true),
  recover: vi.fn(async () => ({ recovered: 2 })),
  scheduled: vi.fn(async () => undefined),
  deployment: vi.fn(async () => undefined),
  missedDeployments: vi.fn(async () => ({ recovered: 1 })),
}));
vi.mock("../hosted-outcome", () => ({ projectCommandOutcomeToHostedAction: hooks.project }));
vi.mock("../hosted-artifacts", () => ({ recoverInterruptedHostedActions: hooks.recover }));
vi.mock("@/lib/scheduled-task/service", async (load) => ({
  ...await load<typeof import("@/lib/scheduled-task/service")>(), recordScheduledRunOutcome: hooks.scheduled,
}));
vi.mock("@/lib/deployment/service", async (load) => ({
  ...await load<typeof import("@/lib/deployment/service")>(),
  settleDeploymentRunsOfCommand: hooks.deployment, settleDeploymentRunsOfEndedCommands: hooks.missedDeployments,
}));

it("tells every submitter that a command ended, also in a process that starts no workers", async () => {
  // Route bundles may have their own module instance in the same process.
  vi.resetModules();
  const { reportCommandOutcome, recoverCommandOutcomes } = await import("@/lib/command/outcome-hooks");
  await reportCommandOutcome("request-1");
  for (const handler of [hooks.project, hooks.scheduled, hooks.deployment]) expect(handler).toHaveBeenCalledExactlyOnceWith("request-1");
  await expect(recoverCommandOutcomes()).resolves.toEqual([
    { submitter: "ai", recovered: 2 },
    { submitter: "deployment", recovered: 1 },
  ]);
  expect(hooks.recover).toHaveBeenCalledOnce();
});
