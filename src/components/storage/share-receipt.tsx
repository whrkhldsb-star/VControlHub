"use client";

import { useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { useSessionGate } from "@/lib/auth/session-context";
import { isAbortError } from "@/lib/errors/adapters";
import { ApiError } from "@/lib/http/api-client-error";
import { useI18n } from "@/lib/i18n/use-locale";
import { isRecord } from "@/lib/type-guards";
import { randomId } from "@/lib/ui/random-id";

export type ShareReceipt = { requestId: string; committed: boolean };

export function shareReceiptFailure(error: unknown, requestId: string): ShareReceipt | undefined {
  if (isAbortError(error)) return;
  if (error instanceof ApiError) {
    const details = error.body.details;
    if (error.status === 409 && isRecord(details) && details.shareRequestId === requestId) {
      return { requestId, committed: true };
    }
    if (error.status < 500 && error.status !== 408) return;
  }
  return { requestId, committed: false };
}

/** One request at a time. Keep only the UUID through a lost response, never its password or token. */
export function useShareSubmission() {
  const pending = useRef<string | undefined>(undefined);
  const [receipt, setReceipt] = useState<ShareReceipt>();

  function reset() {
    pending.current = undefined;
    setReceipt(undefined);
  }

  async function submit<T>(send: (requestId: string) => Promise<T>) {
    const requestId = pending.current ?? randomId();
    try {
      const result = await send(requestId);
      reset();
      return result;
    } catch (error) {
      const issue = shareReceiptFailure(error, requestId);
      if (issue) {
        pending.current = requestId;
        setReceipt(issue);
      }
      throw error;
    }
  }

  return { receipt, submit, reset };
}

export function ShareReceiptNotice({ receipt, onReset }: { receipt?: ShareReceipt; onReset?: () => void }) {
  const { t } = useI18n();
  const gate = useSessionGate();
  if (!receipt) return null;
  return (
    <Notice tone="warning" compact>
      {!receipt.committed && <p>{t("sharesPage.receipt.unknown")}</p>}
      {gate.authenticated && !gate.permissions.includes("share:read") ? t("sharesPage.receipt.askManager") : (
        <a className="inline-block py-1 underline" href={`/shares?requestId=${encodeURIComponent(receipt.requestId)}#share-records`} target="_blank" rel="noreferrer">
          {t("sharesPage.receipt.check")}
        </a>
      )}
      {receipt.committed && onReset && (
        <ActionButton type="button" size="sm" variant="secondary" className="ml-2" onClick={onReset}>
          {t("sharesPage.receipt.startNew")}
        </ActionButton>
      )}
    </Notice>
  );
}
