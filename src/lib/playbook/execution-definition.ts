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
import { Prisma } from "@prisma/client";
import { hostedEndpointFingerprint, type HostedEndpointRow } from "@/lib/ai/hosted-endpoint";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

import type { PlaybookStep } from "./types";
import { projectWebhookConfig } from "./webhook-result";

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
export type PlaybookRiskTarget = HostedEndpointRow & { policyTags: string[] };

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
 * A reviewed run binds the rendered commands, target order, connection identities, operating systems and policy tags.
 */
export function playbookRiskInputsSha256(
  rendered: readonly RenderedPlaybookCommand[],
  targets: ReadonlyMap<string, PlaybookRiskTarget | string>,
): string {
  return sha256(canonicalJson({
    v: 2,
    commands: rendered.map((entry) => ({
      stepId: entry.stepId,
      command: entry.command,
      targets: entry.serverIds.map((id) => {
        const row = targets.get(id);
        // An OS-only legacy snapshot can never match a reviewed endpoint.
        return row && typeof row !== "string"
          ? [id, row.operatingSystem, hostedEndpointFingerprint(row), [...row.policyTags].sort()]
          : [id, row ?? null, null];
      }),
    })),
  }));
}

/** Freeze only the details a reviewer may see. In particular webhook credentials never enter the card. */
export function playbookReviewSteps(steps: readonly PlaybookStep[], mayReadDefinition: boolean) {
  return steps.map(step => {
    const common = { id: step.id, type: step.type, retry: step.retry, timeoutSec: step.timeoutSec };
    if (!mayReadDefinition) return common;
    if (step.type === "run_command") return { ...common, name: step.name,
      command: renderPlaybookCommand(step.config.command, step.config.variables), serverIds: [...step.config.serverIds] };
    if (step.type === "send_notification") return { ...common, name: step.name, recipient: step.config.recipientUserId,
      subject: step.config.subject, body: step.config.body };
    const webhook = projectWebhookConfig(step);
    return { ...common, name: /https?:\/\//i.test(step.name) ? webhook.host : step.name, ...webhook };
  });
}

/** Lock all risk inputs in deterministic order; a review covers the whole chain, even on a later step or retry. */
export async function lockReviewedPlaybookRisk(tx: Prisma.TransactionClient, rendered: RenderedPlaybookCommand[], digest: string) {
  const ids = [...new Set(rendered.flatMap(step => step.serverIds))];
  const rows = ids.length ? await tx.$queryRaw<PlaybookRiskTarget[]>`
    SELECT id, host, port, username, "connectionType", "sshKeyId", "managementMode", "agentTokenHash", "operatingSystem", "teamId", "hostKeySha256", "policyTags"
    FROM servers WHERE enabled AND id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE` : [];
  const targets = new Map(rows.map(row => [row.id, row]));
  if (!ids.every(id => targets.has(id)) || playbookRiskInputsSha256(rendered, targets) !== digest) {
    throw new ForbiddenError(t("backend.ai.automationProposalChanged"));
  }
  return targets;
}

/** Input for the command-creation transaction, for both initial attempts and retries. */
export function reviewedPlaybookGuards(steps: PlaybookStep[], digest: string) {
  const rendered = renderPlaybookCommands(steps);
  const checkRun = (tx: Prisma.TransactionClient) => lockReviewedPlaybookRisk(tx, rendered, digest);
  const checkCommand = async (tx: Prisma.TransactionClient, stepId: string, command: string, ids: string[]) => {
    const step = rendered.find(item => item.stepId === stepId);
    if (!step || step.command !== command || JSON.stringify(step.serverIds) !== JSON.stringify(ids)) {
      throw new ForbiddenError(t("backend.ai.automationProposalChanged"));
    }
    const rows = await checkRun(tx);
    return ids.map(id => rows.get(id)!.operatingSystem);
  };
  return { checkRun, checkCommand };
}
