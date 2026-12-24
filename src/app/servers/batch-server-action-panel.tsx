"use client";

import { useEffect, useState } from "react";

import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";
import { useServerForm } from "./use-server-form";
import { ActionButton } from "@/components/action-button";
import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import { Notice } from "@/components/ui-primitives";

/** Switches several servers off at once. */
export function BatchServerActionPanel() {
  const { t } = useI18n();
  const [state, formAction] = useServerForm("batch-disable");
  const [selected, setSelected] = useState<ServerTarget[]>([]);
  const [enabledCount, setEnabledCount] = useState(0);
  const [disableConfirming, setDisableConfirming] = useState(false);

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

      <div className="mt-4">
        <ServerTargetPicker kind="batch" onEnabledCount={setEnabledCount} selected={selected}
          onChange={(rows) => { setSelected(rows); setDisableConfirming(false); }} />
      </div>
      <Notice tone="info" compact className="mt-4">
        {t("serversPage.batchPanel.enableIndividual")}
      </Notice>

      <form action={formAction} className="mt-3 flex flex-wrap gap-2">
        {selected.map(({ id }) => (
          <input key={id} type="hidden" name="serverIds" value={id} />
        ))}
        <input type="hidden" name="enabled" value="false" />
        {!disableConfirming ? (
          <ActionButton
            variant="warning"
            disabled={selected.length === 0}
            onClick={() => setDisableConfirming(true)}
          >
            {t("serverCardActions.toggle.disable")}
          </ActionButton>
        ) : (
          // The way back comes first, where the first press was: with the same words on a button in the same
          // place, a double click went through both steps.
          <>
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
      </form>
    </section>
  );
}
