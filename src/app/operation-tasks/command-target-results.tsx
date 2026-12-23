"use client";

import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import type { TFn } from "@/lib/i18n/core";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";

/** One server of a command as GET /api/commands/[id] answers it. */
export type CommandTargetDetail = {
  id: string;
  serverId?: string;
  dispatchOrder?: number;
  status: string;
  skipReason?: string | null;
  outcomeUnknown?: boolean;
  executionChannel?: string | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  server?: { id: string; name: string; host?: string | null } | null;
};

export type CommandTargetCounts = { total: number; completed: number; failed: number; running: number; waiting: number; cancelled: number };

export const COMMAND_STATUS_TONE: Record<string, StatusTone> = {
  PENDING_APPROVAL: "warning",
  APPROVED: "accent",
  RUNNING: "accent",
  CANCELLING: "warning",
  COMPLETED: "success",
  FAILED: "danger",
  REJECTED: "danger",
  CANCELLED: "neutral",
};

const GROUPS = ["failed", "running", "waiting", "cancelled", "completed"] as const;
const GROUP_OF: Record<string, (typeof GROUPS)[number]> = {
  FAILED: "failed", RUNNING: "running", CANCELLING: "running", APPROVED: "waiting", PENDING_APPROVAL: "waiting",
  REJECTED: "cancelled", CANCELLED: "cancelled", COMPLETED: "completed",
};
const groupOf = (target: CommandTargetDetail) => GROUP_OF[target.status] ?? "waiting";

function countTargets(targets: CommandTargetDetail[]): CommandTargetCounts {
  const counts = { total: targets.length, completed: 0, failed: 0, running: 0, waiting: 0, cancelled: 0 };
  for (const target of targets) counts[groupOf(target)] += 1;
  return counts;
}

/** "3 servers: 1 failed, 2 succeeded", failed ones first; the groups nothing is in are left out. */
export function describeTargetCounts(t: TFn, counts: CommandTargetCounts) {
  const parts = GROUPS.filter((group) => counts[group] > 0).map((group) => t(`operationTasksPage.targets.${group}`, { count: counts[group] }));
  return t("operationTasksPage.targets.summary", { count: counts.total, parts: parts.join(t("common.listSeparator")) });
}

function Output({ label, title, text, tone }: { label: string; title: string; text: string; tone: "plain" | "danger" }) {
  const colour = tone === "danger" ? "text-[var(--danger)]" : "text-[var(--text-secondary)]";
  return (
    <div>
      <div className={`mb-1 text-[11px] font-medium ${tone === "danger" ? colour : "text-[var(--text-muted)]"}`}>{title}</div>
      <pre
        tabIndex={0}
        aria-label={`${label} ${title}`}
        className={`max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--surface)] px-2.5 py-2 font-mono text-xs ${colour}`}
      >
        {text}
      </pre>
    </div>
  );
}

function TargetResult({ target, label, canary, hidden }: { target: CommandTargetDetail; label: string; canary: boolean; hidden: boolean }) {
  const { t } = useI18n();
  const running = target.status === "RUNNING" || target.status === "CANCELLING";
  return (
    <div data-inset className="space-y-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="break-all text-xs font-medium text-[var(--text-primary)]">{label}</span>
          {canary ? <Badge tone="accent">{t("operationTasksPage.commandDialog.rolloutCanary")}</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* The status and the exit code are two reads, the exit code the later one: a line still running says only that. */}
          {!running && target.exitCode !== null && target.exitCode !== undefined ? (
            <Badge>{t("operationTasksPage.commandDialog.exitCode", { code: target.exitCode })}</Badge>
          ) : null}
          {target.status === "CANCELLED" && target.skipReason ? (
            <StatusBadge tone="warning">
              {t("operationTasksPage.commandDialog.targetSkipped", { reason: t(`requestsPage.halt.${target.skipReason}`) })}
            </StatusBadge>
          ) : (
            <StatusBadge tone={COMMAND_STATUS_TONE[target.status] ?? "neutral"}>{getDomainStatusLabel(t, target.status)}</StatusBadge>
          )}
          {target.outcomeUnknown ? (
            <StatusBadge tone="danger">{t("operationTasksPage.commandDialog.targetOutcomeUnknown")}</StatusBadge>
          ) : null}
        </div>
      </div>
      {hidden ? null : target.stdout || target.stderr ? (
        <div className="space-y-2">
          {target.stdout ? <Output label={label} title={t("operationTasksPage.commandDialog.stdout")} text={target.stdout} tone="plain" /> : null}
          {target.stderr ? <Output label={label} title={t("operationTasksPage.commandDialog.stderr")} text={target.stderr} tone="danger" /> : null}
        </div>
      ) : (
        <p className="text-xs text-[var(--text-muted)]">
          {/* An Agent hands its output over when the command ends; over SSH it arrives while the command runs. */}
          {t(!running ? "operationTasksPage.commandDialog.noOutput"
            : target.executionChannel === "AGENT" ? "operationTasksPage.commandDialog.outputAtTheEnd" : "operationTasksPage.commandDialog.outputNotYet")}
        </p>
      )}
    </div>
  );
}

/** How a command went on each server, with its output: the servers where it failed first, then those still at it. */
export function CommandTargetResults({ targets, canaryFirst = false, commandHidden = false }: {
  targets: CommandTargetDetail[];
  canaryFirst?: boolean;
  commandHidden?: boolean;
}) {
  const { t } = useI18n();
  const numbered = targets.map((target, index) => ({ target, order: target.dispatchOrder ?? index, number: index + 1 }));
  numbered.sort((a, b) => GROUPS.indexOf(groupOf(a.target)) - GROUPS.indexOf(groupOf(b.target)) || a.order - b.order);
  return (
    <div className="space-y-3">
      <p className="text-xs font-medium text-[var(--text-secondary)]">{describeTargetCounts(t, countTargets(targets))}</p>
      {numbered.map(({ target, order, number }) => (
        <TargetResult
          key={target.id}
          target={target}
          label={target.server?.name || t("requestsPage.card.targetNumber", { number })}
          canary={canaryFirst && order === 0}
          hidden={commandHidden}
        />
      ))}
    </div>
  );
}
