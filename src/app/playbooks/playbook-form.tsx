"use client";

import { useState } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  type DragEndEvent,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { changedPlaybookFields, fieldLabelClass, fieldInputClass, monoFieldInputClass, makeNewStep, reorderSteps, stepPayload } from "./playbook-types";
import type { PlaybookFields, TriggerType, SerializedPlaybook, SerializedStep, ServerOption } from "./playbook-types";
import { SortableStepCard } from "./sortable-step-card";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Chip, Notice } from "@/components/ui-primitives";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { Plus } from "@/components/icons";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { cronExpressionProblem, describeCron } from "@/lib/scheduled-task/describe-cron";

/** The value of a trigger setting, as the form keeps it (a string), or the default for a new playbook. */
function triggerValue(playbook: SerializedPlaybook | undefined, key: string, fallback: string): string {
  const value = playbook?.triggerConfig[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

type PlaybookFormProps = {
  playbook?: SerializedPlaybook;
  onClose: () => void;
  onSaved?: () => void | Promise<void>;
  servers: ServerOption[];
  /** playbook:run, which changing when a saved playbook runs takes. */
  canRun?: boolean;
};

function usePlaybookDraft({ playbook, onClose, onSaved, canRun = true }: PlaybookFormProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const editing = playbook !== undefined;
  // A saved playbook's trigger, switch and retries decide when it runs as its owner: changing them takes
  // playbook:run. The server refused it after the fact; the fields say so before.
  const scheduleLocked = editing && !canRun;
  const stepsRedacted = playbook?.steps.some((step) => step.type === "run_command" && typeof step.config.command !== "string");
  const [name, setName] = useState(playbook?.name ?? "");
  const [description, setDescription] = useState(playbook?.description ?? "");
  const [triggerType, setTriggerType] = useState<TriggerType>(playbook?.triggerType ?? "cron");
  const [cronExpression, setCronExpression] = useState(triggerValue(playbook, "expression", "0 3 * * *"));
  const [metricName, setMetricName] = useState(triggerValue(playbook, "metric", "cpu_usage"));
  const [metricOperator, setMetricOperator] = useState(triggerValue(playbook, "operator", "gt"));
  const [metricThreshold, setMetricThreshold] = useState(triggerValue(playbook, "threshold", "80"));
  const [chainRetry, setChainRetry] = useState(String(playbook?.chainRetry ?? 0));
  const [enabled, setEnabled] = useState(playbook?.enabled ?? true);
  const [steps, setSteps] = useState<SerializedStep[]>(() =>
    playbook ? playbook.steps.map((step) => ({ ...step, config: { ...step.config } })) : [makeNewStep()],
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty,
    onDiscard: onClose,
  });
  // A schedule the form can already tell is wrong is said under the field and not sent: the server refused it in
  // English after the submit, and an imported one that slipped through left the playbook parked.
  const cronProblem = triggerType === "cron" ? cronExpressionProblem(cronExpression) : null;
  const cronProblemText = cronProblem === null
    ? null
    : cronProblem.kind === "fields"
      ? t("scheduledTasks.cron.invalid")
      : t("playbooksPage.cron.fieldInvalid", { field: t(`playbooksPage.cron.field.${cronProblem.field}`) });

  const addStep = () => {
    setDirty(true); setSteps((prev) => [...prev, makeNewStep()]);
  };
  const removeStep = (id: string) => {
    setDirty(true); setSteps((prev) => prev.filter((s) => s.id !== id));
  };
  const updateStep = (id: string, patch: Partial<SerializedStep>) => {
    setDirty(true);
    setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };
  const updateStepConfig = (id: string, patch: Record<string, unknown>) => {
    setDirty(true);
    setSteps((prev) =>
      prev.map((s) => (s.id === id ? { ...s, config: { ...s.config, ...patch } } : s)),
    );
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleStepDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setDirty(true);
    setSteps((prev) => reorderSteps(prev, String(active.id), String(over.id)));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const missingTargets = steps.some(
        (s) =>
          s.type === "run_command" &&
          (!Array.isArray(s.config.serverIds) || (s.config.serverIds as string[]).length === 0),
      );
      if (!stepsRedacted && missingTargets) {
        setError(t("playbooksPage.step.serversRequired"));
        setSubmitting(false);
        return;
      }
      // A schedule this account may not change is not sent either, so it does not hold the other fields up.
      if (cronProblemText && !scheduleLocked) {
        setError(t("playbooksPage.cron.fixFirst"));
        setSubmitting(false);
        return;
      }
      // An empty threshold used to become 0 and submit silently.
      if (triggerType === "metric" && String(metricThreshold).trim() === "") {
        setError(t("playbooksPage.error.thresholdRequired"));
        setSubmitting(false);
        return;
      }
      const triggerConfig: Record<string, unknown> =
        triggerType === "manual"
          ? {}
          : triggerType === "cron"
            ? { expression: cronExpression }
            : { metric: metricName, operator: metricOperator, threshold: Number(metricThreshold) };
      const fields: PlaybookFields = {
        name,
        description: description || null,
        triggerType,
        triggerConfig,
        steps: steps.map(stepPayload),
        chainRetry: Number(chainRetry),
        enabled,
      };
      // An edit sends what changed, and nothing when nothing did.
      const changes = editing ? changedPlaybookFields(playbook, fields) : fields;
      if (editing && Object.keys(changes).length === 0) {
        addToast("info", t("playbooksPage.toast.unchanged"));
        setDirty(false);
        onClose();
        return;
      }
      if (editing) await api.patch(`/api/playbooks/${playbook.id}`, { id: playbook.id, ...changes });
      else await api.post("/api/playbooks", changes);
      addToast("success", editing ? t("playbooksPage.toast.updated", { name }) : t("playbooksPage.toast.created"));
      setDirty(false);
      await onSaved?.();
      onClose();
    } catch (err) {
      setError(getErrorMessage(err, t(editing ? "playbooksPage.editForm.error" : "playbooksPage.createForm.error")));
    } finally {
      setSubmitting(false);
    }
  };

  return {
    t, editing, scheduleLocked, stepsRedacted, name, setName, description, setDescription,
    triggerType, setTriggerType, cronExpression, setCronExpression, metricName, setMetricName,
    metricOperator, setMetricOperator, metricThreshold, setMetricThreshold, chainRetry,
    setChainRetry, enabled, setEnabled, steps, submitting, error, setDirty, requestDiscard,
    discardDialog, cronProblemText, addStep, removeStep, updateStep, updateStepConfig, sensors,
    handleStepDragEnd, handleSubmit,
  };
}

function PlaybookTriggerFields({ draft }: { draft: ReturnType<typeof usePlaybookDraft> }) {
  const {
    t, scheduleLocked, triggerType, setTriggerType, cronExpression, setCronExpression, metricName,
    setMetricName, metricOperator, setMetricOperator, metricThreshold, setMetricThreshold, setDirty,
    cronProblemText,
  } = draft;
  return (
    <>
      <div className="space-y-1.5">
        <div id="playbook-trigger-type-label" className={fieldLabelClass}>
          {t("playbooksPage.createForm.triggerType")}
        </div>
        <div className="flex gap-2" role="radiogroup" aria-labelledby="playbook-trigger-type-label">
          {(["cron", "metric", "manual"] as const).map((opt) => (
            <label
              key={opt}
              data-tile=""
              data-selected={triggerType === opt ? "" : undefined}
              className={`flex min-h-11 items-center gap-2 px-3 py-2 text-sm text-[var(--text-secondary)] transition ${scheduleLocked ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
            >
              <input
                type="radio"
                name="trigger-type"
                value={opt}
                checked={triggerType === opt}
                onChange={() => setTriggerType(opt)}
                disabled={scheduleLocked}
                className="accent-[var(--color-action)]"
              />
              <span>{opt === "cron" ? t("playbooksPage.createForm.triggerCron") : opt === "metric" ? t("playbooksPage.createForm.triggerMetric") : t("playbooksPage.createForm.triggerManual")}</span>
            </label>
          ))}
        </div>
        {scheduleLocked && <p className="text-xs text-[var(--text-muted)]">{t("playbooksPage.editForm.scheduleLocked")}</p>}
      </div>

      {triggerType === "manual" ? (
        <Notice tone="info" compact>{t("playbooksPage.createForm.manualHint")}</Notice>
      ) : triggerType === "cron" ? (
        <div className="space-y-1.5">
          <label htmlFor="playbook-cron" className={fieldLabelClass}>
            {t("playbooksPage.triggerConfig.cron")}
          </label>
          <input
            id="playbook-cron"
            value={cronExpression}
            onChange={(e) => setCronExpression(e.target.value)}
            required
            disabled={scheduleLocked}
            placeholder={t("playbooksPage.triggerConfig.cronPlaceholder")}
            className={monoFieldInputClass}
          />
          {cronProblemText ? (
            <Notice tone="danger" compact data-testid="playbook-cron-problem">{cronProblemText}</Notice>
          ) : (
            <Notice tone="info" compact>
              {t("scheduledTasksPage.preview.label", {
                value: describeCron(cronExpression, t) ?? t("scheduledTasks.cron.custom"),
              })}
            </Notice>
          )}
          <p className="text-xs text-[var(--text-muted)]">{t("playbooksPage.createForm.cronHint", { zone: APP_TIME_ZONE })}</p>
          {!scheduleLocked && (
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: t("scheduledTasks.preset.hourly"), expr: "0 * * * *" },
                { label: t("scheduledTasks.preset.daily3am"), expr: "0 3 * * *" },
                { label: t("scheduledTasks.preset.dailyMidnight"), expr: "0 0 * * *" },
                { label: t("scheduledTasks.preset.weeklyMon9am"), expr: "0 9 * * 1" },
                { label: t("scheduledTasks.preset.monthly1st"), expr: "0 0 1 * *" },
                { label: t("scheduledTasks.preset.every5min"), expr: "*/5 * * * *" },
              ].map((preset) => (
                <Chip
                  key={preset.expr}
                  selected={cronExpression === preset.expr}
                  onClick={() => { setDirty(true); setCronExpression(preset.expr); }}
                >
                  {preset.label}
                </Chip>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-1.5">
            <label htmlFor="playbook-metric" className={fieldLabelClass}>
              {t("playbooksPage.triggerConfig.metric")}
            </label>
            <select
              id="playbook-metric"
              value={metricName}
              onChange={(e) => setMetricName(e.target.value)}
              disabled={scheduleLocked}
              className={fieldInputClass}
            >
              <option value="cpu_usage">{t("playbooksPage.metric.cpu_usage")}</option>
              <option value="mem_usage">{t("playbooksPage.metric.mem_usage")}</option>
              <option value="disk_usage">{t("playbooksPage.metric.disk_usage")}</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="playbook-operator" className={fieldLabelClass}>
              {t("playbooksPage.triggerConfig.operator")}
            </label>
            <select
              id="playbook-operator"
              value={metricOperator}
              onChange={(e) => setMetricOperator(e.target.value)}
              disabled={scheduleLocked}
              className={fieldInputClass}
            >
              {["gt", "gte", "lt", "lte", "eq"].map((op) => (
                <option key={op} value={op}>
                  {t(`playbooksPage.operator.${op}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="playbook-threshold" className={fieldLabelClass}>
              {t("playbooksPage.triggerConfig.threshold")}
            </label>
            <input
              id="playbook-threshold"
              type="number"
              step="any"
              value={metricThreshold}
              onChange={(e) => setMetricThreshold(e.target.value)}
              disabled={scheduleLocked}
              className={fieldInputClass}
            />
          </div>
          </div>
          <p className="text-xs text-[var(--text-muted)]">{t("playbooksPage.createForm.metricHint")}</p>
        </div>
      )}
    </>
  );
}

/**
 * A new playbook, or the changes to one (`playbook`): the same fields either way, sent as a POST or as a PATCH of
 * that playbook. Editing used to mean deleting the playbook and building it again.
 */
export function PlaybookForm(props: PlaybookFormProps) {
  const { servers } = props;
  const draft = usePlaybookDraft(props);
  const {
    t, editing, scheduleLocked, stepsRedacted, name, setName, description, setDescription,
    chainRetry, setChainRetry, enabled, setEnabled, steps, submitting, error, setDirty,
    requestDiscard, discardDialog, addStep, removeStep, updateStep, updateStepConfig, sensors,
    handleStepDragEnd, handleSubmit,
  } = draft;

  return (
    <form onSubmit={handleSubmit}
      onChangeCapture={() => setDirty(true)} className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor="playbook-name" className={fieldLabelClass}>
            {t("playbooksPage.createForm.name")}
          </label>
          <input
            id="playbook-name"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            placeholder={t("playbooksPage.createForm.namePlaceholder")}
            className={fieldInputClass}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="playbook-chain-retry" className={fieldLabelClass}>
            {t("playbooksPage.createForm.chainRetry")}
          </label>
          <input
            id="playbook-chain-retry"
            type="number"
            min={0}
            max={5}
            value={chainRetry}
            onChange={(e) => setChainRetry(e.target.value)}
            disabled={scheduleLocked}
            className={fieldInputClass}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <label htmlFor="playbook-description" className={fieldLabelClass}>
          {t("playbooksPage.createForm.description")}
        </label>
        <textarea
          id="playbook-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          className={`${fieldInputClass} resize-y`}
        />
      </div>

      <PlaybookTriggerFields draft={draft} />

      {stepsRedacted ? (
        <ol aria-label={t("playbooksPage.createForm.stepsTitle")}>
          {steps.map((step) => <li key={step.id}>{step.name || t(`playbooksPage.stepType.${step.type}`)}</li>)}
        </ol>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <div className={fieldLabelClass}>{t("playbooksPage.createForm.stepsTitle")}</div>
            <ActionButton icon={<Plus size={16} aria-hidden />} size="sm"
              variant="outline"
              onClick={addStep}>
              {t("playbooksPage.createForm.addStep")}
            </ActionButton>
          </div>
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleStepDragEnd}>
            <SortableContext items={steps.map((step) => step.id)} strategy={verticalListSortingStrategy}>
              <div className="space-y-2" aria-label={t("playbooksPage.createForm.stepsSortableRegion")}>
                {steps.map((step, idx) => (
                  <SortableStepCard
                    key={step.id}
                    step={step}
                    index={idx}
                    stepCount={steps.length}
                    servers={servers}
                    onRemove={removeStep}
                    onUpdate={updateStep}
                    onConfigChange={updateStepConfig}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </div>
      )}

      <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          disabled={scheduleLocked}
          className="accent-[var(--color-action)]"
        />
        {/* "Enable on save" is a new playbook's default; a saved one is on or off. */}
        {t(editing ? "playbooksPage.editForm.enabled" : "playbooksPage.createForm.enabled")}
      </label>

      {/* By the button that was pressed: the form is several screens long. */}
      {error && (
        <Notice tone="danger">{error}</Notice>
      )}

      <div className="flex gap-3 pt-2">
        <ActionButton variant="primary"
          type="submit"
          disabled={submitting}>
          {submitting ? t("playbooksPage.createForm.submitting") : t(editing ? "playbooksPage.editForm.submit" : "playbooksPage.createForm.submit")}
        </ActionButton>
        <ActionButton
          type="button" variant="secondary"
          onClick={requestDiscard}>
          {t("playbooksPage.createForm.cancel")}
        </ActionButton>
      </div>
      {discardDialog}
    </form>
  );
}
