// @vitest-environment node
import { expect, it, vi } from "vitest";
import "@/lib/composition/worker-registry";

const hooks = vi.hoisted(() => ({
  project: vi.fn(async () => true),
  recover: vi.fn(async () => ({ recovered: 2 })),
}));
vi.mock("../hosted-outcome", () => ({ projectCommandOutcomeToHostedAction: hooks.project }));
vi.mock("../hosted-artifacts", () => ({ recoverInterruptedHostedActions: hooks.recover }));

it("binds hosted outcomes during bootstrap even when this process starts no workers", async () => {
  // Route bundles may have their own module instance in the same process.
  vi.resetModules();
  const { reportCommandOutcome, recoverCommandOutcomes } = await import("@/lib/command/outcome-hooks");
  await reportCommandOutcome("request-1");
  expect(hooks.project).toHaveBeenCalledExactlyOnceWith("request-1");
  await expect(recoverCommandOutcomes()).resolves.toEqual({ recovered: 2 });
  expect(hooks.recover).toHaveBeenCalledOnce();
});
