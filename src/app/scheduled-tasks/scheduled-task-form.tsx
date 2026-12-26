import { EditorSnippetPicker, homogeneousTargetOs } from "@/components/snippet-picker";
import { WindowsCommandHint } from "@/components/windows-command-hint";
import { renderCommand } from "@/lib/command-template/render";
import { useState, useMemo, useRef } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Chip, Notice, SegmentedControl } from "@/components/ui-primitives";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";
import { APP_TIME_ZONE, appTimeZoneDateTimeLocal, zonedDateTimeToIso } from "@/lib/datetime/time-zone";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { SevereScheduleDialog, severeRefusal, type SevereSchedule } from "@/components/command/severe-command";
import { changedTaskFields, type TaskFormValues } from "./task-changes";
import {
  describeCron,
  isFiveFieldCron,
  isShortIntervalWithApproval,
  SHORT_APPROVAL_INTERVAL_MINUTES,
} from "@/lib/scheduled-task/describe-cron";
import type { ScheduledTaskListRow as Task } from "@/lib/scheduled-task/task-list";

export type ServerOption = { id: string; name: string; enabled: boolean; operatingSystem?: string };
export type TemplateOption = { id: string; name: string; description: string | null; command: string; rollbackCommand: string | null; variables: string[]; tags: string[] };

const fieldLabelClass = UI_LABEL;
const fieldInputClass = UI_INPUT;
const monoFieldInputClass = `${UI_INPUT} font-mono`;

/** Form preview: the plain reading when there is one, otherwise what to fix or expect. */
function describeCronPreview(expr: string, t: (key: string, vars?: Record<string, string | number>) => string) {
  if (!isFiveFieldCron(expr)) return t("scheduledTasks.cron.invalid");
  return describeCron(expr, t) ?? t("scheduledTasks.cron.custom");
}

type TaskFormProps = {
  task?: Task;
  servers: ServerOption[];
  templates: TemplateOption[];
  canApprove: boolean;
  canReadServers?: boolean;
  onClose: () => void;
};

function useTaskForm({ task, servers, templates, canApprove, onClose }: TaskFormProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const editing = task !== undefined;
  const [name, setName] = useState(task?.name ?? "");
  const [scheduleType, setScheduleType] = useState<"CRON" | "ONCE">(task?.scheduleType ?? "CRON");
  // A one-off task keeps a placeholder expression: switching it to recurring starts from the usual default.
  const [cronExpression, setCron] = useState(task?.scheduleType === "CRON" ? task.cronExpression : "0 3 * * *");
  const [runAt, setRunAt] = useState(task?.runAt ? appTimeZoneDateTimeLocal(new Date(task.runAt)) : "");
  // A saved task holds the rendered commands. Only an explicit template selection should render them again.
  const [templateId, setTemplateId] = useState<string | null>(task?.templateId ? null : "");
  const [variables, setVariables] = useState<Record<string, string>>({});
  const [command, setCommand] = useState(task?.command ?? "");
  const [reason, setReason] = useState(task?.reason ?? "");
  const [plan, setPlan] = useState(task?.plan ?? "");
  const [verificationCommand, setVerificationCommand] = useState(task?.verificationCommand ?? "");
  const [rollbackCommand, setRollbackCommand] = useState(task?.rollbackCommand ?? "");
  // Only the most severe operations ask: an account that may run commands unreviewed starts a schedule unattended.
  // Ticked, every run waits for someone else's approval; an account that may not run them unreviewed cannot untick it.
  const [approvalRequired, setApprovalRequired] = useState(task?.approvalRequired ?? !canApprove);
  const [selectedServerIds, setSelectedServerIds] = useState<Set<string>>(() => new Set(task?.serverIds ?? []));
  const { run, busyKey, error, setError } = useAsyncAction();
  const submitting = busyKey !== null;
  const [severe, setSevere] = useState<SevereSchedule | null>(null);
  // Cancel asked nothing and dropped what was typed (the playbook form asks).
  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });
  // A task that runs without per-run approval runs what an approver signed off on: only an approver may change
  // its command or its servers. The server refused it after the fact; the fields say so before.
  const whatRunsLocked = editing && task.approvalRequired === false && !canApprove;
  const cronPreview = useMemo(() => describeCronPreview(cronExpression, t), [cronExpression, t]);
  const selectedTemplate = templates.find((template) => template.id === templateId) ?? null;
  const renderedCommand = selectedTemplate ? renderCommand(selectedTemplate.command, variables) : command;
  const renderedRollback = selectedTemplate?.rollbackCommand
    ? renderCommand(selectedTemplate.rollbackCommand, variables) : rollbackCommand;

  const toggleServer = (id: string) => {
    setSelectedServerIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedServerIds.size === 0) {
      // With servers listed and none ticked: the sentence used here said that no server was enabled.
      setError(t(enabledServers.length > 0 ? "scheduledTasks.selectTarget" : "scheduledTasks.noEnabledServers"));
      return;
    }
    await run("save", async () => {
      const values: TaskFormValues = {
        name,
        scheduleType,
        cronExpression,
        runAt: scheduleType === "ONCE" ? zonedDateTimeToIso(runAt) : undefined,
        command: renderedCommand,
        reason,
        plan,
        verificationCommand,
        rollbackCommand: renderedRollback,
        approvalRequired,
        templateId: templateId === null ? task?.templateId : templateId || undefined,
        serverIds: Array.from(selectedServerIds),
      };
      // An edit sends what changed, and nothing when nothing did.
      const changes = editing ? changedTaskFields(task, values) : null;
      if (changes && Object.keys(changes).length === 0) {
        addToast("info", t("scheduledTasksPage.unchanged"));
        setDirty(false);
        onClose();
        return;
      }
      const save = async (confirmed?: { acknowledgeRisk: true }) => {
        if (editing) {
          await api.patch("/api/scheduled-tasks", { id: task.id, ...changes, ...confirmed });
        } else {
          await api.post("/api/scheduled-tasks", {
            ...values,
            plan: plan || undefined,
            verificationCommand: verificationCommand || undefined,
            rollbackCommand: renderedRollback || undefined,
            ...confirmed,
          });
        }
        addToast("success", editing ? t("scheduledTasksPage.updated", { name }) : t("scheduledTasksPage.created", { name }));
        setDirty(false);
        onClose();
      };
      await save().catch((refused: unknown) => {
        const risk = severeRefusal(refused);
        if (!risk) throw refused;
        setSevere({ ...risk, command: renderedCommand, serverNames: servers.filter((s) => selectedServerIds.has(s.id)).map((s) => s.name), save: () => save({ acknowledgeRisk: true }) });
      });
    }, { fallback: t(editing ? "scheduledTasks.updateFailed" : "scheduledTasks.createFailed") });
  };

  const presetCrons = [
    { label: t("scheduledTasks.preset.hourly"), expr: "0 * * * *" },
    { label: t("scheduledTasks.preset.daily3am"), expr: "0 3 * * *" },
    { label: t("scheduledTasks.preset.dailyMidnight"), expr: "0 0 * * *" },
    { label: t("scheduledTasks.preset.weeklyMon9am"), expr: "0 9 * * 1" },
    { label: t("scheduledTasks.preset.monthly1st"), expr: "0 0 1 * *" },
    { label: t("scheduledTasks.preset.every5min"), expr: "*/5 * * * *" },
  ];

  const enabledServers = servers.filter((s) => s.enabled);
  // A server disabled since the task was saved is still one of its targets: listed, so it can be taken off.
  const listedServers = servers.filter((s) => s.enabled || selectedServerIds.has(s.id));
  const targetOs = homogeneousTargetOs(servers.filter(s => selectedServerIds.has(s.id)), selectedServerIds.size);
  const allEnabledSelected = enabledServers.length > 0 && enabledServers.every((s) => selectedServerIds.has(s.id));

  return {
    t, editing, name, setName, scheduleType, setScheduleType, cronExpression, setCron, runAt,
    setRunAt, templateId, setTemplateId, variables, setVariables, command, setCommand, reason,
    setReason, plan, setPlan, verificationCommand, setVerificationCommand, setRollbackCommand,
    approvalRequired, setApprovalRequired, selectedServerIds, setSelectedServerIds, error,
    submitting, severe, setSevere, setDirty, requestDiscard, discardDialog, whatRunsLocked,
    cronPreview, selectedTemplate, renderedCommand, renderedRollback, toggleServer, handleSubmit,
    presetCrons, enabledServers, listedServers, targetOs, allEnabledSelected, task, templates,
    canApprove,
  };
}

function TaskCommandFields({ form }: { form: ReturnType<typeof useTaskForm> }) {
  const commandEditor = useRef<HTMLTextAreaElement>(null);
  const {
    t, templateId, setTemplateId, variables, setVariables, command, setCommand, plan, setPlan,
    verificationCommand, setVerificationCommand, setRollbackCommand, setDirty, whatRunsLocked,
    selectedTemplate, renderedCommand, renderedRollback, targetOs, task, templates,
  } = form;
  return (
    <>
      <div className="space-y-1.5">
        <label htmlFor="scheduled-task-template" className={fieldLabelClass}>{t("scheduledTasks.template")}</label>
        <select
          id="scheduled-task-template"
          value={templateId ?? "saved"}
          onChange={(e) => {
            const id = e.target.value;
            setTemplateId(id === "saved" ? null : id);
            setVariables({});
            setCommand(id === "saved" ? task?.command ?? "" : renderedCommand);
            setRollbackCommand(id === "saved" ? task?.rollbackCommand ?? "" : id ? "" : renderedRollback);
          }}
          disabled={whatRunsLocked}
          className={fieldInputClass}
        >
          {task?.templateId && <option value="saved">{t("scheduledTasks.savedCommand")}</option>}
          <option value="">{t("scheduledTasks.customCommand")}</option>
          {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
        </select>
      </div>
      {selectedTemplate?.variables.map((variable) => (
        <div key={variable} className="space-y-1.5">
          <label htmlFor={`scheduled-template-${variable}`} className={fieldLabelClass}>{`{{${variable}}}`}</label>
          <input
            id={`scheduled-template-${variable}`}
            value={variables[variable] ?? ""}
            onChange={(e) => setVariables((prev) => ({ ...prev, [variable]: e.target.value }))}
            required
            className={fieldInputClass}
          />
        </div>
      ))}

      <div className="space-y-1.5">
        <label htmlFor="scheduled-task-command" className={fieldLabelClass}>{t("scheduledTasksPage.command")}</label>
        <textarea
          id="scheduled-task-command"
          ref={commandEditor}
          value={renderedCommand}
          onChange={(e) => { if (!selectedTemplate) setCommand(e.target.value); }}
          readOnly={templateId !== "" || whatRunsLocked}
          required
          rows={3}
          placeholder="df -h"
          className={`${monoFieldInputClass} resize-y`}
        />
        {whatRunsLocked && <p className="text-xs text-[var(--text-muted)]">{t("scheduledTasks.unattendedLocked")}</p>}
        {templateId === "" && !whatRunsLocked && <>
          <EditorSnippetPicker osHint={targetOs} mode="immediate" editor={commandEditor} onChange={value => { setCommand(value); setDirty(true); }} />
          <WindowsCommandHint os={targetOs} value={command} onChange={value => { setCommand(value); setDirty(true); }} />
        </>}
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <div className="space-y-1.5">
          <label htmlFor="scheduled-task-plan" className={fieldLabelClass}>{t("scheduledTasks.plan")}</label>
          <textarea id="scheduled-task-plan" value={plan} onChange={(e) => setPlan(e.target.value)} rows={2} className={`${fieldInputClass} resize-y`} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="scheduled-task-verify" className={fieldLabelClass}>{t("scheduledTasks.verify")}</label>
          <input id="scheduled-task-verify" value={verificationCommand} onChange={(e) => setVerificationCommand(e.target.value)} className={monoFieldInputClass} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="scheduled-task-rollback" className={fieldLabelClass}>{t("scheduledTasks.rollback")}</label>
          <input
            id="scheduled-task-rollback"
            value={renderedRollback}
            onChange={(e) => setRollbackCommand(e.target.value)}
            readOnly={Boolean(selectedTemplate?.rollbackCommand)}
            className={monoFieldInputClass}
          />
        </div>
      </div>
    </>
  );
}

/**
 * A new task, or the changes to one (`task`): the same fields either way, sent as a POST or as a PATCH. A task
 * could not be changed once created: fixing a command meant deleting the task and making it again.
 */
export function TaskForm(props: TaskFormProps) {
  const { canReadServers = false } = props;
  const form = useTaskForm(props);
  const {
    t, editing, name, setName, scheduleType, setScheduleType, cronExpression, setCron, runAt,
    setRunAt, reason, setReason, approvalRequired, setApprovalRequired, selectedServerIds,
    setSelectedServerIds, error, submitting, severe, setSevere, setDirty, requestDiscard,
    discardDialog, whatRunsLocked, cronPreview, toggleServer, handleSubmit, presetCrons,
    enabledServers, listedServers, allEnabledSelected, canApprove,
  } = form;

  return (
    // The panel around it has the title: the form was a second card under a second "创建定时任务".
    <form onSubmit={handleSubmit} onChangeCapture={() => setDirty(true)} className="space-y-4">
      {error && <Notice tone="danger">{error}</Notice>}

      <SegmentedControl
        block
        ariaLabel={t("scheduledTasks.schedule.typeLabel")}
        value={scheduleType}
        onChange={(next) => { setDirty(true); setScheduleType(next); }}
        options={[
          { value: "CRON", label: t("scheduledTasks.schedule.recurring") },
          { value: "ONCE", label: t("scheduledTasks.schedule.once") },
        ]}
      />

      <div className="space-y-1.5">
        <label htmlFor="scheduled-task-name" className={fieldLabelClass}>{t("scheduledTasksPage.name")}</label>
        <input id="scheduled-task-name" value={name} onChange={(e) => setName(e.target.value)} required placeholder={t("scheduledTasks.namePlaceholder")} className={fieldInputClass} />
      </div>
      {scheduleType === "CRON" ? (
        <div className="space-y-1.5">
          <label htmlFor="scheduled-task-cron" className={fieldLabelClass}>{t("scheduledTasksPage.cron")}</label>
          <input id="scheduled-task-cron" value={cronExpression} onChange={(e) => setCron(e.target.value)} required placeholder="0 3 * * *" className={monoFieldInputClass} />
          <Notice tone="info" compact>{t("scheduledTasksPage.preview.label", { value: cronPreview })}</Notice>
          <p className="text-xs text-[var(--text-muted)]">{t("scheduledTasks.timezoneApp", { timezone: APP_TIME_ZONE })}</p>
          <div className="flex flex-wrap gap-1.5">
            {presetCrons.map((p) => (
              <Chip key={p.expr} selected={cronExpression === p.expr} onClick={() => { setDirty(true); setCron(p.expr); }}>
                {p.label}
              </Chip>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          <label htmlFor="scheduled-task-run-at" className={fieldLabelClass}>{t("scheduledTasks.runAtLabel")}</label>
          <input id="scheduled-task-run-at" type="datetime-local" value={runAt} onChange={(e) => setRunAt(e.target.value)} required className={fieldInputClass} />
          <p className="text-xs text-[var(--text-muted)]">{t("scheduledTasks.timezoneApp", { timezone: APP_TIME_ZONE })}</p>
        </div>
      )}

      <TaskCommandFields form={form} />
      <div className="flex flex-wrap items-center gap-2">
        <input
          id="scheduled-task-approval"
          type="checkbox"
          checked={approvalRequired}
          // Anyone may switch approval on; only an approver may switch it off.
          disabled={!canApprove && approvalRequired}
          aria-describedby="scheduled-task-approval-hint"
          onChange={(e) => setApprovalRequired(e.target.checked)}
          className="accent-[var(--color-action)]"
        />
        <label htmlFor="scheduled-task-approval" className="ui-label">{t("scheduledTasks.approval.everyRun")}</label>
        <p id="scheduled-task-approval-hint" className="basis-full text-xs text-[var(--text-muted)]">
          <span className="block">{t(approvalRequired ? "scheduledTasks.approval.everyRunHint" : "scheduledTasks.approval.unattendedHint")}</span>
          {!canApprove && <span className="block">{t("scheduledTasks.approval.permissionHint")}</span>}
        </p>
      </div>
      {isShortIntervalWithApproval({ scheduleType, cronExpression, approvalRequired }) && (
        <Notice tone="warning" compact>
          {t("scheduledTasksPage.shortIntervalApproval", { minutes: SHORT_APPROVAL_INTERVAL_MINUTES })}
        </Notice>
      )}

      <div className="space-y-1.5">
        <label htmlFor="scheduled-task-reason" className={fieldLabelClass}>{t("scheduledTasks.reasonLabel")}</label>
        <input id="scheduled-task-reason" value={reason} onChange={(e) => setReason(e.target.value)} className={fieldInputClass} />
      </div>

      {enabledServers.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div id="scheduled-task-target-nodes-label" className={fieldLabelClass}>{t("scheduledTasksPage.servers")}</div>
            <button
              type="button"
              onClick={() => { setDirty(true); setSelectedServerIds(allEnabledSelected ? new Set() : new Set(enabledServers.map((server) => server.id))); }}
              disabled={whatRunsLocked}
              className="text-xs font-medium text-[var(--accent)] hover:underline disabled:cursor-not-allowed disabled:no-underline disabled:opacity-60"
            >
              {allEnabledSelected ? t("scheduledTasks.clearSelection") : t("scheduledTasks.selectAll")}
            </button>
          </div>
          <div className="grid gap-1.5 sm:grid-cols-2" role="group" aria-labelledby="scheduled-task-target-nodes-label">
            {listedServers.map((s) => {
              const checked = selectedServerIds.has(s.id);
              // A disabled server can only be taken off.
              const locked = whatRunsLocked || (!s.enabled && !checked);
              return (
                <label key={s.id} data-tile="" data-selected={checked ? "" : undefined} className={`flex min-h-11 items-center gap-2 px-3 py-2 text-sm text-[var(--text-secondary)] transition ${locked ? "cursor-not-allowed" : "cursor-pointer"} ${s.enabled ? "" : "opacity-60"}`}>
                  <input type="checkbox" checked={checked} disabled={locked} onChange={() => toggleServer(s.id)} className="accent-[var(--color-action)]" />
                  <span className="min-w-0 flex-1">{s.name}</span>
                  {/* The space keeps the name and the mark two words when read out ("web-1 Disabled"). */}
                  {!s.enabled && <>{" "}<span className="shrink-0 text-xs text-[var(--text-muted)]">{t("scheduledTasks.serverDisabled")}</span></>}
                </label>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <Notice tone="warning">{t("scheduledTasks.noEnabledServers")}</Notice>
          {canReadServers ? (
            <ButtonLink href="/servers" size="xs" variant="secondary">
              {t("scheduledTasksPage.openServers")}
            </ButtonLink>
          ) : null}
        </div>
      )}

      <div className="flex gap-3 pt-2">
        <ActionButton variant="primary" type="submit" disabled={submitting || enabledServers.length === 0}>
          {editing
            ? (submitting ? t("scheduledTasks.submit.saving") : t("scheduledTasks.submit.save"))
            : (submitting ? t("scheduledTasks.submit.creating") : t("scheduledTasks.submit.create"))}
        </ActionButton>
        <ActionButton variant="secondary" onClick={requestDiscard}>
          {t("scheduledTasksPage.cancel")}
        </ActionButton>
      </div>
      {discardDialog}
      <SevereScheduleDialog name={name} severe={severe} onClose={() => setSevere(null)} />
    </form>
  );
}
