"use client";

import { useEffect, useState } from "react";

import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";
import { useServerForm } from "./use-server-form";
import { ActionButton } from "@/components/action-button";
import { SelectedServerTargets, ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import { MAX_BATCH_DISABLE_SERVERS } from "@/lib/server/batch-limits";
import { Notice } from "@/components/ui-primitives";

/** Switches several servers off at once. */
export function BatchServerActionPanel() {
  const { t } = useI18n();
  const [state, formAction] = useServerForm("batch-disable");
  const [selected, setSelected] = useState<ServerTarget[]>([]);
  const [enabledCount, setEnabledCount] = useState(0);
  const [disableConfirming, setDisableConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const overLimit = selected.length > MAX_BATCH_DISABLE_SERVERS;
  function changeSelection(rows: ServerTarget[]) {
    setSelected(rows);
    setDisableConfirming(false);
  }

  // After a successful batch toggle, clear multi-select and danger confirm so a
  // revalidate does not leave a one-click re-disable / stale summary.
  // Keyed on the answer, not on its sentence: a second batch that ended with the same words kept its selection.
  useEffect(() => {
    if (!state.success) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- keyed on the answer of the batch
    setSelected([]);
    setDisableConfirming(false);
  }, [state]);

  return (
    <section data-card className="mb-8">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="ui-title-section">
            {t("serversPage.batchPanel.title")}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t("serversPage.batchPanel.desc")}
          </p>
        </div>
        <div className="text-xs text-[var(--text-muted)]">
          {t("serversPage.batchPanel.summary", { enabledCount, selectedCount: selected.length })}
        </div>
      </div>

      {state.error ? (
        <Notice tone="danger" className="mt-4">
          {state.error}
        </Notice>
      ) : null}
      {state.success ? (
        <Notice tone="success" className="mt-4">
          {state.success}
        </Notice>
      ) : null}

      <div className="mt-4" hidden={disableConfirming}>
        <ServerTargetPicker kind="batch" onEnabledCount={setEnabledCount} selected={selected}
          onChange={changeSelection} />
      </div>
      {overLimit ? <Notice tone="warning" className="mt-4">
        {t("serversPage.action.batchTooMany", { count: selected.length, max: MAX_BATCH_DISABLE_SERVERS })}
      </Notice> : null}
      <Notice tone="info" compact className="mt-4">
        {t("serversPage.batchPanel.enableIndividual")}
      </Notice>

      <form action={async data => {
        if (!disableConfirming || submitting || overLimit || !selected.length) return;
        setSubmitting(true);
        try { await formAction(data); }
        finally { setSubmitting(false); }
      }}>
        <fieldset disabled={submitting} className="mt-3 flex min-w-0 flex-wrap gap-2">
          {selected.map(({ id }) => (
            <input key={id} type="hidden" name="serverIds" value={id} />
          ))}
          <input type="hidden" name="enabled" value="false" />
          {!disableConfirming ? (
            <ActionButton
              variant="warning"
              disabled={selected.length === 0 || overLimit}
              onClick={() => setDisableConfirming(true)}
            >
              {t("serverCardActions.toggle.disable")}
            </ActionButton>
          ) : (
            // The way back comes first, where the first press was: with the same words on a button in the same
            // place, a double click went through both steps.
            <>
              <div className="min-w-0 basis-full" data-inset>
                <div className="px-3 py-2">
                  <h3 className="ui-title-group">{t("serversPage.batchPanel.review", { count: selected.length })}</h3>
                  <SelectedServerTargets selected={selected} onChange={changeSelection} />
                </div>
              </div>
              <ActionButton variant="secondary" onClick={() => setDisableConfirming(false)}>
                {t("common.cancel")}
              </ActionButton>
              <SubmitButton
                pendingLabel={t("serversPage.batchPanel.processing")}
                variant="danger"
              >
                {t("serversPage.batchPanel.confirmDisable", { count: selected.length })}
              </SubmitButton>
            </>
          )}
        </fieldset>
      </form>
    </section>
  );
}
