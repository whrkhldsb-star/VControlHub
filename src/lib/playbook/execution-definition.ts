/**
 * The reviewed execution definition of a playbook run.
 *
 * A run proposed by the assistant is reviewed as a whole: every step (commands, variables, targets, notification
 * and webhook settings), its retry and timeout policy and the chain retry. The proposal freezes a SHA-256 of that
 * definition, and of the rendered commands with their targets' operating systems (the inputs of the risk the card
 * shows), and the queue compares both under the playbook lock before the run snapshot is written. The same
 * renderer substitutes `{{variables}}` at proposal time and in the executor, so what was classified is exactly
 * what runs.
 */
import { createHash } from "node:crypto";

import type { PlaybookStep } from "./types";

/** `{{ name }}` placeholders a run_command step's variables fill in. An unknown name is left as written. */
export function renderPlaybookCommand(command: string, variables: Record<string, string> | undefined): string {
  const values = variables ?? {};
  return command.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key]! : match,
  );
}

/** JSON with object keys sorted at every depth, so equal definitions hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type PlaybookExecutionDefinition = {
  steps: unknown;
  chainRetry: number;
  teamId: string | null;
};

/** Digest of everything a run executes: steps (with their configs, retries and timeouts), chain retry, customer. */
export function playbookDefinitionSha256(definition: PlaybookExecutionDefinition): string {
  return sha256(canonicalJson({ v: 1, steps: definition.steps ?? null, chainRetry: definition.chainRetry, teamId: definition.teamId ?? null }));
}

export type RenderedPlaybookCommand = { stepId: string; command: string; serverIds: string[] };

/** Every run_command step rendered with its own variables, in step order. */
export function renderPlaybookCommands(steps: readonly PlaybookStep[]): RenderedPlaybookCommand[] {
  return steps.flatMap((step) => step.type === "run_command" && step.config && typeof step.config.command === "string"
    ? [{
        stepId: step.id,
        command: renderPlaybookCommand(step.config.command, step.config.variables),
        serverIds: Array.isArray(step.config.serverIds) ? [...step.config.serverIds] : [],
      }]
    : []);
}

/**
 * Digest of the risk inputs a proposal was classified from: each rendered command and the operating system of
 * each of its targets. A target whose operating system changed (which changes how a command is classified) or a
 * rendered command that changed makes the reviewed risk stale.
 */
export function playbookRiskInputsSha256(
  rendered: readonly RenderedPlaybookCommand[],
  operatingSystems: ReadonlyMap<string, string>,
): string {
  return sha256(canonicalJson({
    v: 1,
    commands: rendered.map((entry) => ({
      stepId: entry.stepId,
      command: entry.command,
      targets: entry.serverIds.map((id) => [id, operatingSystems.get(id) ?? null]),
    })),
  }));
}
