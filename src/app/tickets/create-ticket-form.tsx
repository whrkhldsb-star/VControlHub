"use client";

import { useActionState, useEffect, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";

type Props = {
  servers?: { id: string; name: string; host: string }[];
  /** The ticket is filed: the page closes the form and shows the ticket in its list. */
  onCreated: () => void;
  /** Closes the form on Cancel, which asks first when something was typed. */
  onClose: () => void;
};

/** The fields of a new ticket; its panel (title, card) is the page's. */
export function CreateTicketForm({ servers = [], onCreated, onClose }: Props) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });
  const [state, formAction, pending] = useActionState(async (_prev: { error?: string; success?: boolean; createdId?: string } | null, formData: FormData) => {
    const title = String(formData.get("subject") ?? "").trim();
    const description = String(formData.get("description") ?? "").trim();
    const priority = String(formData.get("priority") ?? "NORMAL").toUpperCase();
    const category = String(formData.get("category") ?? "request");
    if (!title || !description) return { error: t("ticketsPage.form.error.empty") };
    try {
      const data = await api.post<{ ticket?: { id?: string } }>(
        "/api/tickets",
        { subject: title, description, priority, category, relatedServerId: String(formData.get("relatedServerId") ?? "") || undefined },
      );
      setDirty(false);
      return { success: true, createdId: data?.ticket?.id };
    } catch (err) {
      return { error: getErrorMessage(err, t("ticketsPage.form.error.createFailed")) };
    }
  }, null);

  // A refusal is shown in the form (below). A created ticket closes the form: the list it joins is the page.
  useEffect(() => {
    if (!state?.success) return;
    if (state.createdId) {
      addToast("success", t("ticketsPage.form.success.created"), {
        action: { label: t("ticketsPage.form.viewTicket"), href: `/tickets/${encodeURIComponent(state.createdId)}` },
      });
    } else {
      addToast("success", t("ticketsPage.form.success.created"));
    }
    onCreated();
  }, [state, addToast, t, onCreated]);

  // React clears the fields of a form whose action has answered, a refusal included: the ticket as written
  // was gone with it.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state?.error));

  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit}
      onChange={() => setDirty(true)} className="space-y-4">
      {state?.error && <Notice tone="danger" compact>{state.error}</Notice>}
      <div className="grid gap-3 md:grid-cols-3">
        <label className="ui-label grid gap-1.5">
          {t("ticketsPage.form.label.title")}
          <input
            name="subject"
            required
            placeholder={t("ticketsPage.form.subject")}
            className={UI_INPUT}
          />
        </label>
        <label className="ui-label grid gap-1.5">
          {t("ticketsPage.form.label.category")}
          <select
            name="category"
            defaultValue="request"
            className={UI_INPUT}
          >
            <option value="incident">{t("ticketsPage.category.incident")}</option>
            <option value="request">{t("ticketsPage.category.request")}</option>
            <option value="question">{t("ticketsPage.category.question")}</option>
            <option value="feedback">{t("ticketsPage.category.feedback")}</option>
          </select>
        </label>
        <label className="ui-label grid gap-1.5">
          {t("ticketsPage.form.label.priority")}
          <select
            name="priority"
            defaultValue="NORMAL"
            className={UI_INPUT}
          >
            <option value="LOW">{t("ticketsPage.priority.LOW")}</option>
            <option value="NORMAL">{t("ticketsPage.priority.NORMAL")}</option>
            <option value="HIGH">{t("ticketsPage.priority.HIGH")}</option>
            <option value="URGENT">{t("ticketsPage.priority.URGENT")}</option>
          </select>
        </label>
      </div>
      {servers.length > 0 && (
        <label className="ui-label grid gap-1.5">
          {t("ticketsPage.form.label.relatedServer")}
          <select
            name="relatedServerId"
            defaultValue=""
            className={UI_INPUT}
          >
            <option value="">{t("ticketsPage.form.noRelatedServer")}</option>
            {servers.map((s) => (
              <option key={s.id} value={s.id}>{s.name} ({s.host})</option>
            ))}
          </select>
        </label>
      )}
      <label className="ui-label grid gap-1.5">
        {t("ticketsPage.form.label.description")}
        <textarea
          name="description"
          required
          rows={4}
          placeholder={t("ticketsPage.form.description")}
          className={cn(UI_INPUT,"min-h-[6rem] resize-y")}
        />
      </label>
      <div className="flex flex-wrap gap-3">
        <ActionButton type="submit" variant="primary" disabled={pending}>
          {pending ? t("ticketsPage.form.submitting") : t("ticketsPage.form.submit")}
        </ActionButton>
        <ActionButton type="button" variant="secondary" disabled={pending} onClick={requestDiscard}>
          {t("common.cancel")}
        </ActionButton>
      </div>
      {discardDialog}
    </form>
  );
}
