"use client";

import { useState } from "react";
import { copyText } from "@/lib/ui/clipboard";

import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerActionState } from "./use-server-form";
import { ActionButton } from "@/components/action-button";
import { InlineLoading } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type Props = {
  serverId: string;
  serverName: string;
  /** What refers to the server is being looked up. */
  looking: boolean;
  deleteAction: (formData: FormData) => void | Promise<void>;
  deleteState: ServerActionState;
  onCancel: () => void;
};

export function ServerCardDeleteForm({
  serverId,
  serverName,
  looking,
  deleteAction,
  deleteState,
  onCancel,
}: Props) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<boolean | null>(null);
  const isConfirming =
    deleteState.relatedStorageCount !== undefined &&
    !deleteState.success &&
    !deleteState.error;

  return (
    <form action={deleteAction} className="space-y-2">
      <input type="hidden" name="serverId" value={serverId} />
      {isConfirming ? (
        <div
          role="group"
          aria-labelledby={`delete-server-title-${serverId}`}
          aria-describedby={`delete-server-description-${serverId}`}
          data-tone="danger"
          data-inset=""
          className="space-y-3 border-[var(--danger-border)] p-3"
        >
          <input type="hidden" name="confirmDelete" value="true" />
          <div className="space-y-1 text-sm text-[var(--danger)]" role="alert">
            <p id={`delete-server-title-${serverId}`} className="whitespace-pre-wrap break-words font-semibold">
              {t("serversPage.delete.confirmTitle", { name: serverName })}
            </p>
            <div id={`delete-server-description-${serverId}`}>
              {deleteState.relatedStorage?.length ? (
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-[var(--danger)]">
                  {deleteState.relatedStorage.map((node) => (
                    <li key={node.name}>{t(node.fate === "kept" ? "serverCardActions.delete.storageKept" : "serverCardActions.delete.storageDeleted", { name: node.name })}</li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-1 text-xs text-[var(--danger)]">
                {t("serverCardActions.delete.postConfirmHint")}
              </p>
            </div>
          </div>
          <label
            htmlFor={`delete-confirm-name-${serverId}`}
            className="ui-label block whitespace-pre-wrap break-words text-[var(--danger)]"
          >
            {t("serversPage.delete.confirmNameInput", { name: serverName })}
          </label>
          <ActionButton size="sm" variant="secondary" onClick={async () => setCopied(await copyText(serverName))}>
            {t("serversPage.delete.copyName")}
          </ActionButton>
          {copied !== null ? <span role="status" className="text-xs">{t(copied ? "serversPage.delete.copied" : "serversPage.delete.copyFailed")}</span> : null}
          <input
            id={`delete-confirm-name-${serverId}`}
            name="confirmName"
            type="text"
            autoComplete="off"
            className={cn(UI_INPUT, "w-full text-sm")}
          />
          <div className="flex gap-2">
            <SubmitButton
              pendingLabel={t("serverCardActions.delete.pending")}
              variant="danger"
              className="flex-1"
            >
              {t("common.confirmDelete")}
            </SubmitButton>
            <ActionButton variant="secondary" onClick={onCancel} className="flex-1">
              {t("common.cancel")}
            </ActionButton>
          </div>
        </div>
      ) : looking ? <InlineLoading label={t("serverCardActions.delete.pendingLookup")} /> : null}
      {deleteState.error ? (
        <div role="alert" className="text-xs text-[var(--danger)]">
          {deleteState.error}
        </div>
      ) : null}
      {deleteState.success ? (
        <div role="status" className="text-xs text-[var(--success)]">
          {deleteState.success}
        </div>
      ) : null}
    </form>
  );
}
