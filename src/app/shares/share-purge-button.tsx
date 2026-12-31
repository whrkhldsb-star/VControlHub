"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { Notice } from "@/components/ui-primitives";
import type { previewInactiveSharePurge } from "@/lib/share-link/service";
import { Trash2 } from "@/components/icons";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { confirmationHeaders, purgeConfirmation } from "@/lib/operations/confirmation";

/**
 * Delete the records of every revoked and expired link at once. Links that no longer open anything
 * could only accumulate in the list, a page of them at a time.
 */
export function SharePurgeButton({ teamId = null }: { teamId?: string | null }) {
  const router = useRouter();
  const { t } = useI18n();
  const { addToast } = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewInactiveSharePurge>> | null>(null);
  const [confirmedAll, setConfirmedAll] = useState(false);
  const review = async () => {
    setOpen(true); setBusy(true); setError(null); setPreview(null); setConfirmedAll(false);
    try {
      const result = await api.get<Awaited<ReturnType<typeof previewInactiveSharePurge>>>("/api/share-links?previewPurge=inactive");
      if (result.teamId !== teamId) throw new Error(t("sharesPage.purge.changed"));
      setPreview(result);
    } catch (cause) { setError(getErrorMessage(cause, t("sharesPage.purge.failed"))); }
    finally { setBusy(false); }
  };

  const purge = async () => {
    if (!preview || !preview.links || (preview.allCustomers && !confirmedAll)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.delete<{ deleted: number }>("/api/share-links?purge=inactive", {
        headers: confirmationHeaders(purgeConfirmation, preview.revision, confirmedAll),
      });
      setOpen(false);
      addToast(result.deleted > 0 ? "success" : "info", result.deleted > 0 ? t("sharesPage.purge.done", { count: result.deleted }) : t("sharesPage.purge.none"));
      router.refresh();
    } catch (cause) {
      setPreview(null); setConfirmedAll(false);
      setError(getErrorMessage(cause, t("sharesPage.purge.failed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ActionButton size="sm" variant="ghost" icon={<Trash2 aria-hidden />} onClick={() => void review()}>
        {t("sharesPage.purge.button")}
      </ActionButton>
      <Dialog
        open={open}
        title={t("sharesPage.purge.title")}
        busy={busy}
        onClose={() => setOpen(false)}
        footer={<><ActionButton variant="secondary" disabled={busy} onClick={() => setOpen(false)}>{t("common.cancel")}</ActionButton>
          {error && <ActionButton variant="secondary" onClick={() => void review()}>{t("sharesPage.purge.review")}</ActionButton>}
          <ActionButton variant="danger" loading={busy} disabled={!preview?.links || (preview.allCustomers && !confirmedAll)} onClick={() => void purge()}>{t("sharesPage.purge.confirm")}</ActionButton></>}
      >
        <p>{t("sharesPage.purge.description")}</p>
        {preview && <><p className="mt-3 font-medium">{preview.allCustomers ? t("sharesPage.purge.all") : preview.teamName ?? teamId}</p>
          <p>{t("sharesPage.purge.counts", { links: preview.links, logs: preview.logs, customers: preview.customers })}</p>
          {preview.allCustomers && <label className="mt-3 flex items-center gap-2"><input type="checkbox" checked={confirmedAll} onChange={e => setConfirmedAll(e.target.checked)} />{t("sharesPage.purge.acknowledge")}</label>}</>}
        {error && <Notice tone="danger" compact>{error}</Notice>}
      </Dialog>
    </>
  );
}
