"use client";

import { useCallback, useMemo, useState } from "react";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { EmptyState, ListPanel, Toolbar } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { PaginatedList } from "@/components/paginated-list";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { OperationTask } from "@/lib/operation-task/dto";
import { COMMAND_ORIGIN_FILTERS, parseCommandOriginFilter } from "@/lib/command/filed-through";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { AuditChainDrawer } from "@/components/audit-chain-drawer";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { getOperationTaskTitle, getTaskTypeLabel } from "@/lib/i18n/domain-labels";
import { JobEventsDialog } from "./job-events-dialog";
import { JobQueueSummary } from "./job-queue-summary";
import { CommandDetailDialog } from "@/components/command/command-detail-dialog";
import { OperationTaskInsights } from "./operation-task-insights";
import { TaskRow } from "./operation-task-row";
import { useOperationTaskList, type InitialTaskList } from "./use-operation-task-list";

const TASKS_PER_PAGE = 20;

/** Tasks listed here that an account may start itself. */
export type StartableTaskKind = "command" | "deployment" | "backup" | "download";
const STARTABLE_TASK_LABEL: Record<StartableTaskKind, string> = {
  command: "operationTasks.tasks.startable.command",
  deployment: "operationTasks.tasks.startable.deployment",
  backup: "operationTasks.tasks.startable.backup",
  download: "operationTasks.tasks.startable.download",
};

function getSourceLabels(t: (k: string, vars?: Record<string, string | number>) => string): Record<string, string> {
  return {
    job: t("operationTasksPage.source.job"),
    command: t("operationTasksPage.source.command"),
    scheduled: t("operationTasksPage.source.scheduled"),
    download: t("operationTasksPage.source.download"),
    sync: t("operationTasksPage.source.sync"),
    backup: t("operationTasksPage.source.backup"),
    deployment: t("operationTasksPage.source.deployment"),
  };
}

/** A waiting request is withdrawn, a command stopped, a playbook run ended: each question and its button say which. */
function cancelCopyOf(task: OperationTask | null) {
  if (task?.playbookRun) return { title: "operationTasksPage.task.stopPlaybookRunConfirmTitle", description: "operationTasksPage.task.stopPlaybookRunConfirmDesc", confirm: "operationTasksPage.task.stopPlaybookRun" };
  return task?.rawStatus === "PENDING_APPROVAL"
    ? { title: "operationTasksPage.task.withdrawTitle", description: "operationTasksPage.task.withdrawDesc", confirm: "operationTasksPage.task.withdraw" }
    : { title: "operationTasksPage.task.stopCommandTitle", description: "operationTasksPage.task.stopCommandDesc", confirm: "operationTasksPage.task.stopCommand" };
}

function useTaskFilters(initial: InitialTaskList) {
  const { t, locale } = useI18n();
  const sourceLabels = useMemo(() => getSourceLabels(t), [t]);
  const statusFilters = [
    { label: t("operationTasks.filter.all"), value: "all" },
    { label: t("operationTasks.filter.attention"), value: "attention" },
    { label: t("operationTasks.filter.failed"), value: "failed" },
    { label: t("operationTasks.filter.rejected"), value: "rejected" },
    { label: t("operationTasks.filter.running"), value: "running" },
    { label: t("operationTasks.filter.pending"), value: "pending" },
    { label: t("operationTasks.filter.completed"), value: "completed" },
  ] as const;

  const sortOptions = [
    { label: t("operationTasks.sort.recent"), value: "recent" },
    { label: t("operationTasks.sort.attention"), value: "attention" },
  ] as const;

  const { state: urlState, setField: setUrlField, patch: setUrlFields } = useUrlQueryState({
    status: "all",
    type: "",
    taskType: "",
    sort: "recent",
    q: "",
    task: "",
    awaitingApproval: "",
    source: "",
  });
  const statusFilter = (urlState.status || "all") as (typeof statusFilters)[number]["value"];
  const awaitingApprovalOnly = urlState.awaitingApproval === "1" || urlState.awaitingApproval === "true";
  const setStatusFilter = (value: (typeof statusFilters)[number]["value"]) =>
    setUrlFields({ status: value, awaitingApproval: "" });
  const taskTypeFilter = urlState.type || urlState.taskType || "all";
  const setTaskTypeFilter = (value: string) => setUrlFields({ type: value === "all" ? "" : value, taskType: "" });
  const sort = (urlState.sort || "recent") as (typeof sortOptions)[number]["value"];
  const setSort = (value: (typeof sortOptions)[number]["value"]) => setUrlField("sort", value);
  const needle = urlState.q || "";
  const setNeedle = (value: string) => setUrlField("q", value);
  // Where the tasks came from, as the approval centre groups commands (`?source=api`).
  const sourceFilter = parseCommandOriginFilter(urlState.source)?.toLowerCase() ?? "all";
  const setSourceFilter = (value: string) => setUrlField("source", value === "all" ? "" : value);
  const {
    tasks, effectiveCounts, sourceSummary, failureSummary, taskTypeOptions,
    filterKey, exportPath, wsConnected, refresh, refreshing, error,
  } = useOperationTaskList(initial, { statusFilter, taskTypeFilter, sourceFilter, sort, awaitingApprovalOnly, needle });

  const eventsJobId = urlState.task ? urlState.task.replace(/^job:/, "") : null;
  const closeEventsDialog = useCallback(() => {
    setUrlField("task", "");
  }, [setUrlField]);
  const handleViewEvents = useCallback((sourceId: string) => {
    setUrlField("task", `job:${sourceId}`);
  }, [setUrlField]);

  const needleNorm = needle.trim().toLowerCase();
  const visibleTasks = useMemo(
    () =>
      tasks.filter((task) => {
        if (awaitingApprovalOnly && task.rawStatus !== "PENDING_APPROVAL") return false;
        if (!needleNorm) return true;
        return (
          task.title.toLowerCase().includes(needleNorm) ||
          getOperationTaskTitle(t, task).toLowerCase().includes(needleNorm) ||
          (task.actor ?? "").toLowerCase().includes(needleNorm) ||
          (task.apiToken?.name ?? "").toLowerCase().includes(needleNorm) ||
          (task.taskType ?? "").toLowerCase().includes(needleNorm) ||
          task.source.toLowerCase().includes(needleNorm) ||
          (sourceLabels[task.source] ?? "").toLowerCase().includes(needleNorm) ||
          task.sourceId.toLowerCase().includes(needleNorm) ||
          (task.progress ?? "").toLowerCase().includes(needleNorm) ||
          (task.targetEvidence ?? []).some((target) => target.label.toLowerCase().includes(needleNorm))
        );
      }),
    [tasks, needleNorm, awaitingApprovalOnly, sourceLabels, t],
  );

  const quickPills = [
    {
      id: "all",
      label: t("operationTasks.filter.all"),
      count: effectiveCounts.all,
      active: !awaitingApprovalOnly && statusFilter === "all",
      onClick: () => setUrlFields({ status: "all", awaitingApproval: "" }),
    },
    {
      id: "running",
      label: t("operationTasks.filter.running"),
      count: effectiveCounts.running,
      active: !awaitingApprovalOnly && statusFilter === "running",
      onClick: () => setUrlFields({ status: "running", awaitingApproval: "" }),
    },
    {
      id: "awaiting_approval",
      label: t("operationTasksPage.filter.awaitingApproval"),
      count: effectiveCounts.awaitingApproval,
      active: awaitingApprovalOnly,
      onClick: () => setUrlFields({ status: "pending", awaitingApproval: "1" }),
    },
    {
      id: "failed",
      label: t("operationTasks.filter.failed"),
      count: effectiveCounts.failed,
      active: !awaitingApprovalOnly && statusFilter === "failed",
      onClick: () => setUrlFields({ status: "failed", awaitingApproval: "" }),
    },
    {
      id: "rejected",
      label: t("operationTasks.filter.rejected"),
      count: effectiveCounts.rejected,
      active: !awaitingApprovalOnly && statusFilter === "rejected",
      onClick: () => setUrlFields({ status: "rejected", awaitingApproval: "" }),
    },
  ];

  return {
    t, locale, sourceLabels, statusFilters, sortOptions, statusFilter, setStatusFilter,
    taskTypeFilter, setTaskTypeFilter, sort, setSort, needle, setNeedle, sourceFilter,
    setSourceFilter, tasks, sourceSummary, failureSummary, taskTypeOptions, filterKey, exportPath,
    wsConnected, refresh, refreshing, error, eventsJobId, closeEventsDialog, handleViewEvents,
    needleNorm, visibleTasks, quickPills,
  };
}

function TaskFilters({ filters }: { filters: ReturnType<typeof useTaskFilters> }) {
  const {
    t, statusFilters, sortOptions, statusFilter, setStatusFilter, taskTypeFilter, setTaskTypeFilter,
    sort, setSort, needle, setNeedle, sourceFilter, setSourceFilter, taskTypeOptions, exportPath,
    wsConnected, refresh, refreshing, quickPills,
  } = filters;
  return (
    <>
      {/* Compact clickable status pills keep the runs list immediately above the fold */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t("operationTasksPage.recentTasks")}>
        {quickPills.map((pill) => (
          <button
            key={pill.id}
            type="button"
            aria-pressed={pill.active}
            onClick={pill.onClick}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
              pill.active
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]",
            )}
          >
            <span>{pill.label}</span>
            <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--text-muted)]">
              {pill.count}
            </span>
          </button>
        ))}
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              wsConnected ? "bg-[var(--success)]" : "bg-[var(--text-muted)]",
            )}
          />
          {wsConnected ? t("operationTasksPage.live.connected") : t("operationTasksPage.live.polling")}
        </span>
      </div>

      <Toolbar className="mb-0 flex-col items-stretch gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <label className="ui-label flex-1 sm:min-w-48 sm:max-w-xs">
          <span className="mb-1 block">{t("operationTasksPage.filter.search")}</span>
          <input
            type="search"
            value={needle}
            onChange={(event) => setNeedle(event.target.value)}
            placeholder={t("operationTasksPage.filter.searchPlaceholder")}
            aria-label={t("operationTasksPage.filter.search")}
            className={`${UI_INPUT} w-full`}
          />
        </label>
        {/* Two by two on a phone: in a row each they filled its first screen, and the list began below it. */}
        <div className="grid grid-cols-2 gap-3 sm:contents">
        <label className="ui-label min-w-0">
          <span className="mb-1 block">{t("operationTasksPage.filter.status")}</span>
          <select
            data-input
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
            className={`${UI_INPUT} w-full sm:w-auto sm:min-w-32`}
          >
            {statusFilters.map((filter) => <option key={filter.value} value={filter.value}>{filter.label}</option>)}
          </select>
        </label>
        <label className="ui-label min-w-0">
          <span className="mb-1 block">{t("operationTasksPage.filter.taskType")}</span>
          <select
            data-input
            value={taskTypeFilter}
            onChange={(event) => setTaskTypeFilter(event.target.value)}
            className={`${UI_INPUT} w-full sm:w-auto sm:min-w-44`}
          >
            <option value="all">{t("operationTasksPage.filter.allTypes")}</option>
            {taskTypeOptions.map((taskType) => <option key={taskType} value={taskType}>{getTaskTypeLabel(t, taskType)}</option>)}
          </select>
        </label>
        <label className="ui-label min-w-0">
          <span className="mb-1 block">{t("operationTasksPage.filter.source")}</span>
          <select
            data-input
            value={sourceFilter}
            onChange={(event) => setSourceFilter(event.target.value)}
            className={`${UI_INPUT} w-full sm:w-auto sm:min-w-32`}
          >
            <option value="all">{t("requestsPage.originFilter.all")}</option>
            {COMMAND_ORIGIN_FILTERS.map((origin) => <option key={origin} value={origin.toLowerCase()}>{t(`requestsPage.originFilter.${origin}`)}</option>)}
          </select>
        </label>
        <label className="ui-label min-w-0">
          <span className="mb-1 block">{t("operationTasksPage.filter.sort")}</span>
          <select
            data-input
            value={sort}
            onChange={(event) => setSort(event.target.value as typeof sort)}
            className={`${UI_INPUT} w-full sm:w-auto sm:min-w-36`}
          >
            {sortOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
          <ActionButton size="sm" variant="secondary" onClick={() => void refresh(needle)} disabled={refreshing}>
            {refreshing ? t("operationTasks.action.refreshing") : t("operationTasks.action.refresh")}
          </ActionButton>
          <a
            href={exportPath}
            data-action-button
            data-size="sm"
            data-variant="secondary"
          >
            {t("operationTasksPage.export.csv")}
          </a>
        </div>
      </Toolbar>
    </>
  );
}

export function OperationTaskListClient({
  canCreateCommands = false,
  canReadCommands = false,
  canReadDeployments = false,
  canReadBackups = false,
  canReadDownloads = false,
  canReadAudit = false,
  startableTaskKinds = [],
  ...initial
}: InitialTaskList & {
  canCreateCommands?: boolean;
  canReadCommands?: boolean;
  canReadDeployments?: boolean;
  canReadBackups?: boolean;
  canReadDownloads?: boolean;
  canReadAudit?: boolean;
  /** What this account can start itself: the empty list names only these; none means it can only look tasks up. */
  startableTaskKinds?: readonly StartableTaskKind[];
}) {
  const filters = useTaskFilters(initial);
  const {
    t, locale, sourceLabels, setNeedle, tasks, sourceSummary, failureSummary, filterKey, refresh,
    error, eventsJobId, closeEventsDialog, handleViewEvents, needleNorm, visibleTasks,
  } = filters;
  const [inspectedCommand, setInspectedCommand] = useState<{ id: string; canCancel: boolean } | null>(null);
  const [auditChainCommandId, setAuditChainCommandId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<OperationTask | null>(null);
  const cancelCopy = cancelCopyOf(cancelTarget);

  const handleInspectCommand = useCallback((task: OperationTask) => {
    const id = task.commandRequestId ?? task.sourceId;
    setInspectedCommand({ id, canCancel: Boolean(task.canCancelCommand) });
  }, []);
  const handleInspectAuditChain = useCallback((commandRequestId: string) => {
    setAuditChainCommandId(commandRequestId);
  }, []);
  const handleRequestCancel = useCallback((task: OperationTask) => {
    setCancelTarget(task);
  }, []);

  /** A refusal is said in the dialog that asked: on the page the next refresh wiped it away. */
  const handleConfirmCancel = async () => {
    if (!cancelTarget) return;
    const playbookRun = cancelTarget.playbookRun;
    if (playbookRun) {
      // Stops the chain and the command its current step is waiting on.
      await api.post(`/api/playbooks/${encodeURIComponent(playbookRun.playbookId)}/runs/${encodeURIComponent(playbookRun.id)}/cancel`);
    } else await api.patch("/api/commands", { action: "cancel", commandRequestId: cancelTarget.commandRequestId ?? cancelTarget.sourceId });
    setCancelTarget(null);
    void refresh();
  };

  return (
    <div className="flex flex-col gap-5">
      {error && <Notice tone="danger">{error}</Notice>}
      {canReadAudit ? <JobQueueSummary /> : null}

      <TaskFilters filters={filters} />

      <ListPanel
        title={t("operationTasksPage.recentTasks")}
        description={t("operationTasksPage.recentTasksHint")}
        count={visibleTasks.length}
        empty={visibleTasks.length === 0 ? (
          <EmptyState
            text={needleNorm ? t("operationTasksPage.filter.noMatch") : startableTaskKinds.length
              ? t("operationTasks.tasks.emptyStartable", {
                  kinds: new Intl.ListFormat(locale, { type: "disjunction" }).format(startableTaskKinds.map(kind => t(STARTABLE_TASK_LABEL[kind]))),
                })
              : t("operationTasks.tasks.emptyReadOnly")}
            action={needleNorm ? (
              <ActionButton size="sm" variant="secondary" onClick={() => setNeedle("")}>{t("common.clearSearch")}</ActionButton>
            ) : (canCreateCommands || canReadDeployments || canReadBackups || canReadDownloads) ? (
              <div className="flex flex-wrap justify-center gap-2">
                {canCreateCommands ? <ButtonLink href="/commands" size="xs" variant="primary">{t("operationTasksPage.action.runCommand")}</ButtonLink> : null}
                {canReadDeployments ? <ButtonLink href="/deployments" size="xs" variant="secondary">{t("operationTasksPage.source.deployment")}</ButtonLink> : null}
                {canReadBackups ? <ButtonLink href="/backups" size="xs" variant="secondary">{t("operationTasksPage.source.backup")}</ButtonLink> : null}
                {canReadDownloads ? <ButtonLink href="/downloads" size="xs" variant="secondary">{t("operationTasksPage.source.download")}</ButtonLink> : null}
              </div>
            ) : undefined}
          />
        ) : undefined}
      >
        {/* The panel body divides its children; the rows sit one level down inside the pager. */}
        <PaginatedList pageSize={TASKS_PER_PAGE} resetKey={`${filterKey}:${needleNorm}`} className="divide-y divide-[var(--border-subtle)]">
          {visibleTasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              t={t}
              locale={locale}
              sourceLabels={sourceLabels}
              canReadCommands={canReadCommands}
              canReadAudit={canReadAudit}
              onViewEvents={handleViewEvents}
              onInspectCommand={handleInspectCommand}
              onInspectAuditChain={handleInspectAuditChain}
              onRequestCancel={handleRequestCancel}
            />
          ))}
        </PaginatedList>
      </ListPanel>

      {/* Collapsible Insights keeps source and failure breakdowns accessible without burying the task list */}
      <OperationTaskInsights
        taskCount={tasks.length}
        sourceLabels={sourceLabels}
        sourceSummary={sourceSummary}
        failureSummary={failureSummary}
      />

      <JobEventsDialog jobId={eventsJobId} open={eventsJobId !== null} onClose={closeEventsDialog} />
      <CommandDetailDialog
        commandRequestId={inspectedCommand?.id ?? null}
        open={inspectedCommand !== null}
        onClose={() => setInspectedCommand(null)}
        canCreateCommands={canCreateCommands}
        canCancel={inspectedCommand?.canCancel ?? false}
        canReadAudit={canReadAudit}
        onOpenAuditChain={(id) => {
          setInspectedCommand(null);
          setAuditChainCommandId(id);
        }}
        onCancelled={() => void refresh()}
      />
      <AuditChainDrawer
        commandRequestId={auditChainCommandId}
        open={auditChainCommandId !== null}
        onClose={() => setAuditChainCommandId(null)}
      />
      <ConfirmDialog
        open={cancelTarget !== null}
        title={t(cancelCopy.title)}
        description={cancelTarget ? t(cancelCopy.description, { title: getOperationTaskTitle(t, cancelTarget) }) : undefined}
        cancelLabel={t("operationTasksPage.task.back")}
        confirmLabel={t(cancelCopy.confirm)}
        confirmVariant="danger-solid"
        errorFallback={t("operationTasksPage.task.cancelFailed")}
        onCancel={() => setCancelTarget(null)}
        onConfirm={handleConfirmCancel}
      />
    </div>
  );
}
