"use client";

import { useState, useCallback, useMemo, useRef } from "react";
import { EmptyState, PageHeader, Toolbar, SurfacePanel } from "@/components/page-shell";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { PageGuide } from "@/components/page-guide";
import { RowActions } from "@/components/row-actions-menu";
import { StatusBadge } from "@/components/status-badge";
import { Notice } from "@/components/ui-primitives";
import { Disclosure } from "@/components/ui/disclosure";
import { UI_INPUT } from "@/lib/ui/classes";
import { PaginatedList } from "@/components/paginated-list";
import { entryControlId, NEW_ENTRY_BUTTON, useListEditor } from "@/lib/hooks/use-list-editor";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { useOperationTasksLiveSignal } from "@/lib/ws/ws-client-store";
import { commandStatusTone } from "@/lib/command/status-tone";
import { formatDateTime } from "@/lib/datetime/format";
import { IconCalendarClock } from "@/components/nav-icons";
import { Plus } from "@/components/icons";
import { cn } from "@/lib/ui/cn";
import {
  describeCron,
  isShortIntervalWithApproval,
  SHORT_APPROVAL_INTERVAL_MINUTES,
} from "@/lib/scheduled-task/describe-cron";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { CommandOutputButton } from "@/components/command/command-output-button";
import { TargetSummary } from "@/components/command/target-summary";
import Link from "next/link";
import type { ScheduledTaskListPage, ScheduledTaskListRow as Task } from "@/lib/scheduled-task/task-list";
import { type ServerOption, type TemplateOption, TaskForm } from "./scheduled-task-form";
import { runNowKey, useRunNow } from "./run-now";

/** A run that will change by itself; one that waits for an approval may do so for days. */
const RUN_UNDER_WAY = new Set(["PENDING", "APPROVED", "RUNNING", "CANCELLING"]);

type Props = {
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  tasks: Task[];
  initialHasMore?: boolean;
  servers: ServerOption[];
  templates?: TemplateOption[];
  canCreate: boolean;
  canManage: boolean;
  canApprove?: boolean;
  canReadServers?: boolean;
  canReadPlaybooks?: boolean;
};

const statusTone: Record<string, "success" | "warning" | "neutral"> = {
  ACTIVE: "success",
  PAUSED: "warning",
  DISABLED: "neutral",
};

function statusLabelFor(status: string, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (status === "ACTIVE") return t("scheduledTasks.status.active");
  if (status === "PAUSED") return t("scheduledTasks.status.paused");
  if (status === "DISABLED") return t("scheduledTasks.status.disabled");
  return status;
}

function matchesTask(task: Task, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [task.name, task.cronExpression, task.command, task.reason, task.lastResult, task.status, task.latestFailure?.serverName, task.latestFailure?.stderr]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle));
}

function useScheduledTasks({ tasks: initialTasks, initialHasMore = false, canCreate, canManage }: Props) {
  const canOperate = (task: { approvalRequired?: boolean }) => canCreate && (canManage || task.approvalRequired !== false);
  const { t, locale } = useI18n();
  const [tasks, setTasks] = useState(initialTasks);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [loading, setLoading] = useState(false);
  const loadedPages = useRef(1);
  const request = useRef(0);
  const { open: formOpen, editing, panelRef, openNew, openEdit, close: closeForm } = useListEditor<Task>();
  const [taskPendingDelete, setTaskPendingDelete] = useState<Task | null>(null);
  const runStatusLabel = (status: string) => status === "SUPERSEDED" ? t("scheduledTasksPage.runs.superseded") : getDomainStatusLabel(t, status);
  // One task action at a time; only a refused delete is said in place, in the dialog that asked.
  const { run: runTaskAction, busyKey: busyId, error: deleteError, clearError: clearDeleteError } = useAsyncAction();
  const { addToast } = useToast();
  const { state: filters, setField: setFilter } = useUrlQueryState({ q: "" });
  const searchQuery = filters.q;

  const refresh = useCallback(async (append = false) => {
    const generation = ++request.current;
    const last = loadedPages.current + (append ? 1 : 0);
    const rows = new Map((append ? tasks : []).map(task => [task.id, task]));
    setLoading(true);
    try {
      for (let page = append ? last : 1; page <= last; page++) {
        const url = page === 1 ? "/api/scheduled-tasks" : `/api/scheduled-tasks?page=${page}`;
        const data = await api.get<ScheduledTaskListPage>(url);
        if (generation !== request.current) return;
        for (const task of data.tasks) rows.set(task.id, task);
        if (page === last || !data.hasMore) {
          loadedPages.current = page;
          setTasks([...rows.values()]);
          setHasMore(!!data.hasMore);
          break;
        }
      }
    } catch (err) {
      if (generation === request.current) addToast("error", getErrorMessage(err, t("scheduledTasks.refreshFailed")));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [addToast, t, tasks]);

  // A run that was started here is followed until it ends, as on the pages of approvals and deployments.
  const running = tasks.some((task) => task.recentRuns.some((run) => RUN_UNDER_WAY.has(run.status)));
  const { connected } = useOperationTasksLiveSignal(() => { if (running && !loading) void refresh(); }, 500);
  useVisibilityInterval(() => { if (!loading) void refresh(); }, running ? (connected ? 30_000 : 8_000) : null);

  const filteredTasks = useMemo(() => tasks.filter((task) => matchesTask(task, searchQuery)), [tasks, searchQuery]);

  // A toast: the notice these used to fill sat above the toolbar, off screen from a few tasks down.
  const toastFailure = useCallback((message: string) => addToast("error", message), [addToast]);

  const toggleTask = useCallback((id: string) => {
    const target = tasks.find((item) => item.id === id);
    if (!target) return;
    return runTaskAction(id, async () => {
      const status = target.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
      // The saved task as stored, not a list row: the refresh below brings the row.
      const { task } = await api.patch<{ task: Pick<Task, "name" | "status"> }>("/api/scheduled-tasks", { id, status });
      addToast("success", t(task.status === "PAUSED" ? "scheduledTasks.toggledPaused" : "scheduledTasks.toggledActive", { name: task.name }));
      void refresh();
    }, { fallback: t("scheduledTasks.toggleFailed"), onError: toastFailure });
  }, [addToast, refresh, runTaskAction, t, tasks, toastFailure]);

  const refreshAfterRun = useCallback(() => { void refresh(); }, [refresh]);
  const { runNow, dialog: runNowDialog } = useRunNow({ runAction: runTaskAction, onRan: refreshAfterRun });

  // The dialog stays open with the reason in it; it used to close first and leave the reason above the list.
  const deleteTask = useCallback((task: Task) => runTaskAction(task.id, async () => {
    await api.delete(`/api/scheduled-tasks?id=${encodeURIComponent(task.id)}`);
    setTaskPendingDelete(null);
    addToast("success", t("scheduledTasks.deleted", { name: task.name }));
    void refresh();
  }, { fallback: t("scheduledTasks.deleteFailed") }), [addToast, refresh, runTaskAction, t]);

  return {
    canOperate, t, locale, tasks, hasMore, loading, formOpen, editing, panelRef, openNew, openEdit,
    closeForm, taskPendingDelete, setTaskPendingDelete, runStatusLabel, busyId, deleteError,
    clearDeleteError, setFilter, searchQuery, refresh, filteredTasks, toggleTask, runNow,
    runNowDialog, deleteTask, canCreate,
  };
}

function ScheduledTasks({ list }: { list: ReturnType<typeof useScheduledTasks> }) {
  const {
    canOperate, t, locale, tasks, formOpen, openNew, openEdit, taskPendingDelete,
    setTaskPendingDelete, runStatusLabel, busyId, clearDeleteError, setFilter, searchQuery,
    filteredTasks, toggleTask, runNow, canCreate,
  } = list;
  return (
    <>
      {/* While the first task is being written the form is the page: no "nothing matches" under it. */}
      {tasks.length === 0 && formOpen ? null : tasks.length === 0 ? (
        <EmptyState
          icon={<IconCalendarClock />}
          variant="boxed"
          title={t("scheduledTasks.empty.title")}
          text={t(canCreate ? "scheduledTasks.empty.hint" : "scheduledTasks.empty.readOnlyHint")}
          action={canCreate ? (
            <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={openNew}>
              {t("scheduledTasksPage.create")}
            </ActionButton>
          ) : undefined}
        />
      ) : filteredTasks.length === 0 ? (
        <EmptyState
          text={`${t("scheduledTasksPage.search.empty", { query: searchQuery })}`}
          variant="boxed"
          action={
            <ActionButton size="sm" variant="secondary" onClick={() => setFilter("q", "")}>
              {t("common.clearSearch")}
            </ActionButton>
          }
        />
      ) : (
        <PaginatedList pageSize={20} resetKey={searchQuery} className="space-y-3">
          {filteredTasks.map((task) => (
            <article key={task.id} data-card className="p-5 transition-colors duration-150 hover:bg-[var(--surface-elevated)]">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="ui-title-section">{task.name}</h2>
                    <StatusBadge tone={statusTone[task.status] ?? "neutral"} size="sm">
                      {statusLabelFor(task.status, t)}
                    </StatusBadge>
                  </div>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-xs text-[var(--text-muted)]">
                    {task.scheduleType === "ONCE" ? t("scheduledTasks.schedule.once") : (
                      <>
                        <span>Cron{t("common.colon")}<code className="font-mono text-[var(--accent)]">{task.cronExpression}</code></span>
                        {describeCron(task.cronExpression, t) ? <span>{describeCron(task.cronExpression, t)}</span> : null}
                      </>
                    )}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2 text-xs text-[var(--text-muted)]">
                    <span>{task.source === "AI" ? t("scheduledTasks.source.ai") : t("scheduledTasks.source.manual")}</span>
                    <span>{task.approvalRequired ? t("scheduledTasks.approval.everyRun") : t("scheduledTasks.approval.once")}</span>
                    {task.runAt && <span>{t("scheduledTasks.runAt", { time: formatDateTime(task.runAt, locale) })}</span>}
                  </div>
                  {isShortIntervalWithApproval(task) && (
                    <Notice tone="warning" compact className="mt-2">
                      {t("scheduledTasksPage.shortIntervalApproval", { minutes: SHORT_APPROVAL_INTERVAL_MINUTES })}
                    </Notice>
                  )}
                  {task.canReadBody ? <details data-inset className="mt-2.5 max-w-full px-3 py-1.5 text-xs text-[var(--accent)]">
                    <summary className="cursor-pointer"><span className="sr-only">{t("ux.fullCommand")}: </span><code className="whitespace-pre-wrap [overflow-wrap:anywhere]">{task.command.slice(0, 96)}{task.command.length > 96 ? "…" : ""}</code></summary>
                    <pre className="mt-2 select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{task.command}</pre>
                  </details> : (
                    <p id={`restricted-${task.id}`} className="mt-2 text-sm text-[var(--text-secondary)]">{t("scheduledTasksPage.restricted")}</p>
                  )}
                  {task.reason && <p className="mt-1.5 text-xs text-[var(--text-muted)]">{t("scheduledTasksPage.reason", { reason: task.reason })}</p>}
                  {(task.plan || task.verificationCommand || task.rollbackCommand) && (
                    <Disclosure variant="inset" className="mt-2" title={t("scheduledTasks.plan")}>
                      <p className="whitespace-pre-wrap break-words text-xs text-[var(--text-muted)]">{task.plan}</p>
                      {task.verificationCommand && (
                        <div className="mt-2 text-xs">{t("scheduledTasks.verify")}<pre className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{task.verificationCommand}</pre></div>
                      )}
                      {task.rollbackCommand && (
                        <div className="mt-1 text-xs">{t("scheduledTasks.rollback")}<pre className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{task.rollbackCommand}</pre></div>
                      )}
                    </Disclosure>
                  )}
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-[var(--text-muted)]">
                    <div>{t("scheduledTasksPage.targetNodes", { count: task.serverIds.length })}</div>
                    <div>{t("scheduledTasksPage.runCount", { count: task.runCount })}</div>
                    <div>{t("scheduledTasksPage.lastRun", { time: formatDateTime(task.lastRunAt, locale) })}</div>
                    <div>{t("scheduledTasksPage.nextRun", { time: formatDateTime(task.nextRunAt, locale) })}</div>
                  </div>
                  <TargetSummary targets={task.targets} />
                  {task.canReadBody && <div data-inset className="mt-3 px-3 py-2 text-xs text-[var(--text-muted)]">
                    <div className="mb-1 font-medium text-[var(--text-secondary)]">{t("scheduledTasksPage.recentLogs")}</div>
                    {task.latestFailure ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {task.latestFailure.exitCode === null
                            ? t("scheduledTasksPage.failure.server", { name: task.latestFailure.serverName })
                            : t("scheduledTasksPage.failure.serverExit", { name: task.latestFailure.serverName, code: task.latestFailure.exitCode })}
                          {task.latestFailure.stderr && <span className="block select-text">{task.latestFailure.stderr}</span>}
                        </span>
                        <CommandOutputButton commandRequestId={task.latestFailure.commandRequestId} canCreateCommands={canCreate} label={t("scheduledTasksPage.failure.output")} />
                      </div>
                    ) : task.recentRuns[0] && task.recentRuns[0].dispatchedAt === task.lastRunAt ? (
                      // The newest run as every other run is shown; the stored sentence only repeated its request's id. An
                      // attempt that failed before it became a run is newer than any run: its sentence says why.
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge tone={commandStatusTone(task.recentRuns[0].status)} size="sm">{runStatusLabel(task.recentRuns[0].status)}</StatusBadge>
                        <CommandOutputButton commandRequestId={task.recentRuns[0].commandRequestId} canCreateCommands={canCreate} size="xs" />
                      </div>
                    ) : <div className="whitespace-pre-wrap break-words">{task.lastResult || t("scheduledTasks.empty.lastResult")}</div>}
                  </div>}
                  {task.recentRuns.length > 0 && (
                    <Disclosure variant="inset" className="mt-2" title={t("scheduledTasksPage.runs.title", { count: task.recentRuns.length })}>
                      <ul className="space-y-1.5" data-task-runs={task.id}>
                        {task.recentRuns.map((run) => (
                          <li key={run.id} className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
                            <StatusBadge tone={commandStatusTone(run.status)} size="sm">{runStatusLabel(run.status)}</StatusBadge>
                            <span className="text-[var(--text-muted)]">{formatDateTime(run.dispatchedAt, locale)}</span>
                            {run.creatorName && <span>{t("scheduledTasksPage.runs.creator", { name: run.creatorName })}</span>}
                            {run.manual && <span>{run.triggeredBy ? t("scheduledTasksPage.runs.triggeredBy", { name: run.triggeredBy }) : t("scheduledTasksPage.runs.manual")}</span>}
                            <CommandOutputButton commandRequestId={run.commandRequestId} canCreateCommands={canCreate} size="xs" />
                            <Link href={commandRequestHref(run.commandRequestId)} className="font-medium text-[var(--accent)] underline underline-offset-2">
                              {t("scheduledTasksPage.runs.openRequest")}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </Disclosure>
                  )}
                </div>
                {/* Run stands on the card; change, pause and delete are in its menu, as on the playbook cards. */}
                {canOperate(task) && (
                  <RowActions
                    name={task.name}
                    menuTriggerId={entryControlId(task.id)}
                    primary={{
                      label: t("scheduledTasksPage.retry"),
                      onSelect: () => runNow(task),
                      disabled: busyId !== null || (!task.approvalRequired && !task.canReadBody),
                      busy: busyId === runNowKey(task),
                      describedBy: !task.canReadBody ? `restricted-${task.id}` : undefined,
                    }}
                    items={[
                      {
                        label: t("scheduledTasksPage.edit"),
                        onSelect: () => openEdit(task),
                        disabled: formOpen,
                        note: formOpen ? t("scheduledTasksPage.editBusy") : undefined,
                      },
                      {
                        label: task.status === "ACTIVE" ? t("scheduledTasks.pause") : t("scheduledTasks.resume"),
                        onSelect: () => toggleTask(task.id),
                        disabled: busyId !== null,
                        busy: busyId === task.id && taskPendingDelete === null,
                      },
                      {
                        label: t("scheduledTasksPage.delete"),
                        onSelect: () => { clearDeleteError(); setTaskPendingDelete(task); },
                        disabled: busyId !== null,
                        danger: true,
                      },
                    ]}
                  />
                )}
              </div>
            </article>
          ))}
        </PaginatedList>
      )}
    </>
  );
}

export function ScheduledTaskListClient(props: Props) {
  const { header, servers, canManage, templates = [], canApprove = false, canReadServers = false, canReadPlaybooks = false } = props;
  const list = useScheduledTasks(props);
  const {
    t, tasks, hasMore, loading, formOpen, editing, panelRef, openNew, closeForm, taskPendingDelete,
    setTaskPendingDelete, busyId, deleteError, setFilter, searchQuery, refresh, runNowDialog,
    deleteTask, canCreate,
  } = list;

  return (
    <div className="space-y-6">
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
          {canReadPlaybooks ? (
            <ButtonLink href="/playbooks" size="sm" variant="secondary">
              {t("scheduledTasksPage.openPlaybooks")}
            </ButtonLink>
          ) : null}
          {canCreate && !formOpen ? (
            <ActionButton id={NEW_ENTRY_BUTTON} icon={<Plus size={16} aria-hidden />} variant="primary" onClick={openNew}>
              {t("scheduledTasksPage.create")}
            </ActionButton>
          ) : null}
        </PageHeader>
      ) : null}
      <PageGuide
        title={t("scheduledTasksPage.guide.title")}
        summary={t("scheduledTasksPage.guide.summary")}
        steps={[
          t("scheduledTasksPage.guide.step1"),
          t("scheduledTasksPage.guide.step2"),
          t("scheduledTasksPage.guide.step3"),
        ]}
        links={[
          { label: t("scheduledTasks.template"), href: "/templates" },
          ...(canReadPlaybooks ? [{ label: t("scheduledTasksPage.openPlaybooks"), href: "/playbooks" }] : []),
        ]}
      />
      {/* Nothing to search until there is a task. */}
      {tasks.length > 0 ? (
        <Toolbar>
          <label htmlFor="scheduled-task-log-search" className="sr-only">{t("scheduledTasksPage.search.label")}</label>
          <input
            id="scheduled-task-log-search"
            type="search"
            value={searchQuery}
            onChange={(e) => setFilter("q", e.target.value)}
            placeholder={t("scheduledTasks.searchPlaceholder")} className={cn(UI_INPUT, "w-full sm:w-96")}
          />
        </Toolbar>
      ) : null}

      {formOpen && (
        <div ref={panelRef} className="mb-1 scroll-mt-24">
          <SurfacePanel title={editing ? t("scheduledTasksPage.editTitle", { name: editing.name }) : t("scheduledTasksPage.create")}>
            {/* Keyed by what is edited: opening another task starts from its own values. */}
            <TaskForm
              key={editing?.id ?? "new"}
              task={editing ?? undefined}
              servers={servers}
              templates={templates}
              canApprove={canApprove && canManage}
              canReadServers={canReadServers}
              onClose={() => { closeForm(); void refresh(); }}
            />
          </SurfacePanel>
        </div>
      )}

      <ScheduledTasks list={list} />
      {hasMore && <ActionButton loading={loading} disabled={loading} onClick={() => void refresh(true)}>
        {t("scheduledTasks.loadMore")}
      </ActionButton>}
      {runNowDialog}
      <ConfirmDialog
        open={taskPendingDelete !== null}
        title={t("scheduledTasksPage.delete.title")}
        description={t("scheduledTasksPage.delete.desc", { name: taskPendingDelete?.name ?? "" })}
        cancelLabel={t("scheduledTasksPage.cancel")}
        confirmLabel={t("scheduledTasksPage.delete.confirm")}
        busy={busyId !== null}
        error={deleteError}
        onCancel={() => { if (!busyId) setTaskPendingDelete(null); }}
        onConfirm={() => taskPendingDelete && deleteTask(taskPendingDelete)}
        closeOnBackdrop={false}
      />
    </div>
  );
}
