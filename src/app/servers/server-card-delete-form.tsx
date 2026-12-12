"use client";

import { useState } from "react";
import { copyText } from "@/lib/ui/clipboard";
import { useRouter } from "next/navigation";

import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerActionState } from "./use-server-form";
import { ActionButton } from "@/components/action-button";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type Props = {
  serverId: string;
  serverName: string;
  deleteAction: (formData: FormData) => void | Promise<void>;
  deleteState: ServerActionState;
};

export function ServerCardDeleteForm({
  serverId,
  serverName,
  deleteAction,
  deleteState,
}: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const [copied, setCopied] = useState<boolean | null>(null);
  const isConfirming =
    deleteState.relatedStorageCount !== undefined &&
    !deleteState.success &&
    !deleteState.error;
  const relatedStorageCount = deleteState.relatedStorageCount ?? 0;

  return (
    <form action={deleteAction} className="space-y-2">
      <input type="hidden" name="serverId" value={serverId} />
      {isConfirming ? (
        <div
          role="group"
          aria-labelledby={`delete-server-title-${serverId}`}
          aria-describedby={`delete-server-description-${serverId}`}
          data-tone="rose"
          data-inset=""
          className="space-y-3 border-[var(--danger-border)] p-3"
        >
          <input type="hidden" name="confirmDelete" value="true" />
          <div className="space-y-1 text-sm text-[var(--danger)]" role="alert">
            <p id={`delete-server-title-${serverId}`} className="whitespace-pre-wrap break-words font-semibold">
              {t("serversPage.delete.confirmTitle", { name: serverName })}
            </p>
            <div id={`delete-server-description-${serverId}`}>
              {relatedStorageCount > 0 ? (
                <p className="mt-1 text-xs text-[var(--danger)]">
                  {t("serverCardActions.delete.relatedStorageHint", { count: relatedStorageCount })}
                </p>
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
            <ActionButton variant="secondary"
              onClick={() => router.refresh()}

              className="flex-1"
            >
              {t("serverCardActions.delete.cancel")}
            </ActionButton>
          </div>
        </div>
      ) : (
        <SubmitButton
          pendingLabel={t("serverCardActions.delete.pendingLookup")}
          variant="danger"
          className="w-full"
        >
          {t("serverCardActions.delete.confirm")}
        </SubmitButton>
      )}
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
