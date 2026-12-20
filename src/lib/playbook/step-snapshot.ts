import type { PlaybookStep } from "./types";

/** Mutable playbook definitions cannot identify the step that produced an old receipt. */
export function snapshotSteps(executionState: unknown) {
  const state = executionState as { schemaVersion?: number; stepsSnapshot?: PlaybookStep[] } | null;
  return (state?.schemaVersion === 1 || state?.schemaVersion === 2) && Array.isArray(state.stepsSnapshot) ? state.stepsSnapshot : [];
}

export function stepServerIds(step: PlaybookStep) {
  return step?.type === "run_command" && Array.isArray(step.config?.serverIds)
    ? step.config.serverIds.filter(id => typeof id === "string") : [];
}
