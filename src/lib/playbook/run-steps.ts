import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { prisma } from "@/lib/db";
import { redactSensitiveValue } from "@/lib/logging";
import { renderPlaybookCommand } from "./execution-definition";
import type { PlaybookRunStep, PlaybookStep } from "./types";
import { snapshotSteps, stepServerIds } from "./step-snapshot";
import { projectWebhookConfig } from "./webhook-result";

function commandPreview(config: Extract<PlaybookStep, { type: "run_command" }>["config"]) {
  if (typeof config?.command !== "string") return;
  // Mask by variable name before interpolation (e.g. echo {{token}}), then mask literal credentials.
  const variables = Object.fromEntries(Object.entries(config.variables ?? {}).flatMap(([key, value]) =>
    typeof value === "string" ? [[key, String(redactSensitiveValue(value, key))]] : []));
  return maskCommandOutput(renderPlaybookCommand(config.command, variables), 2000) ?? undefined;
}

type HistoryRow = { executionState: unknown; dryRun: boolean; teamId: string | null };

/** A renamed host keeps its historical name, but a moved or revoked host is no longer visible. */
export async function projectRunSteps(rows: HistoryRow[], showCommands: boolean, session?: TeamSession) {
  const snapshots = rows.map(row => snapshotSteps(row.executionState));
  const ids = [...new Set(snapshots.flatMap(steps => steps.flatMap(stepServerIds)))];
  const servers = ids.length && showCommands && session && sessionHasPermission(session, "server:read")
    ? await prisma.server.findMany({
      where: { id: { in: ids }, ...serverTeamWhere(session, "read") },
      select: { id: true, teamId: true, name: true },
    }) : [];
  const visible = new Map(servers.map(server => [server.id, server]));
  return rows.map((row, index) => {
    const state = row.executionState as { targetNames?: Record<string, unknown> } | null;
    const plan: PlaybookRunStep[] = [];
    for (const step of snapshots[index]!) {
      if (typeof step?.id !== "string" || typeof step.name !== "string") continue;
      const item: PlaybookRunStep = { stepId: step.id, name: step.name, targets: [] };
      if (step.type === "run_command" && showCommands) {
        for (const id of stepServerIds(step)) {
          const server = visible.get(id);
          if (!server || server.teamId !== row.teamId) continue;
          const name = state?.targetNames?.[id];
          item.targets.push(typeof name === "string" ? name : server.name);
        }
        if (row.dryRun) item.preview = commandPreview(step.config);
      } else if (step.type === "call_webhook") {
        const { method, host } = projectWebhookConfig(step);
        item.targets.push(`${method} ${host}`);
        if (/https?:\/\//i.test(item.name)) item.name = method;
      }
      plan.push(item);
    }
    return plan;
  });
}
