"use client";

import { useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { Dialog } from "@/components/ui/dialog";
import { CheckboxField, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ItsmConnectionRecord, ItsmDirection, ItsmProvider } from "@/lib/itsm/types";
import { UI_INPUT } from "@/lib/ui/classes";

const PROVIDERS: ItsmProvider[] = ["generic_webhook", "slack", "telegram", "dingtalk", "feishu"];
const DIRECTIONS: ItsmDirection[] = ["bidirectional", "outbound", "inbound"];

const EMPTY = {
  name: "",
  provider: "generic_webhook" as ItsmProvider,
  direction: "bidirectional" as ItsmDirection,
  webhookUrl: "",
  chatId: "",
  webhookSecret: "",
  botToken: "",
  workspace: "",
  defaultPriority: "",
  defaultCategory: "",
  createOnInbound: true,
};

function formCredentials(form: typeof EMPTY) {
  const key = form.provider === "slack" || form.provider === "feishu" ? "signingSecret" : "webhookSecret";
  return {
    ...(form.webhookSecret.trim() ? { [key]: form.webhookSecret.trim() } : {}),
    ...(form.provider === "telegram" && form.botToken.trim() ? { botToken: form.botToken.trim() } : {}),
  };
}

function connectionConfig(form: typeof EMPTY) {
  // Hidden fields can still have a value after a channel change.
  const telegram = form.provider === "telegram";
  return {
    ...(!telegram && form.webhookUrl.trim() ? { webhookUrl: form.webhookUrl.trim() } : {}),
    ...(telegram && form.chatId.trim() ? { chatId: form.chatId.trim() } : {}),
    ...(form.workspace.trim() ? { workspace: form.workspace.trim() } : {}),
    ...(form.defaultPriority ? { defaultPriority: form.defaultPriority } : {}),
    ...(form.defaultCategory.trim() ? { defaultCategory: form.defaultCategory.trim() } : {}),
    createOnInbound: form.createOnInbound,
  };
}

/** The fields as an existing connection fills them. Secrets are never sent to the page: they start empty. */
function fieldsOf(connection: ItsmConnectionRecord): typeof EMPTY {
  return {
    ...EMPTY,
    name: connection.name,
    provider: connection.provider,
    direction: connection.direction,
    chatId: connection.config.chatId ?? "",
    workspace: connection.config.workspace ?? "",
    defaultPriority: connection.config.defaultPriority?.toUpperCase() ?? "",
    defaultCategory: connection.config.defaultCategory ?? "",
    createOnInbound: connection.config.createOnInbound !== false,
  };
}

/**
 * The body of a `PATCH /api/itsm/connections/[id]` for an edit.
 *
 * A secret field left empty is left out, which the API reads as "keep the stored one": the address, the
 * signing secret and the bot token can be rotated one at a time, and the inbound callback address (which
 * is the connection's id) stays what the other system already calls. The config is sent whole, since the
 * API replaces it: the settings this form does not edit go back as they were.
 */
export function buildItsmConnectionUpdate(connection: ItsmConnectionRecord, form: typeof EMPTY): Record<string, unknown> {
  const submitted = { ...form, provider: connection.provider };
  const { idempotentDelivery } = connection.config;
  const credentials = formCredentials(submitted);
  return {
    name: form.name.trim(),
    direction: form.direction,
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    config: {
      ...(idempotentDelivery !== undefined ? { idempotentDelivery } : {}),
      ...connectionConfig(submitted),
    },
  };
}

/**
 * The fields of an ITSM/IM connection: a new one, or (with `connection`) an existing one being edited. Its
 * panel (title, card or dialog) is the page's. A refusal is said here, where the connection was described,
 * and the form closes once the connection is saved.
 */
function InboundDefaults({ form, edit }: { form: typeof EMPTY; edit: (patch: Partial<typeof EMPTY>) => void }) {
  const { t } = useI18n();
  return <>
    <label className="ui-label space-y-1">
      <span>{t("itsmPage.field.defaultPriority")}</span>
      <select className={UI_INPUT} value={form.defaultPriority} onChange={event => edit({ defaultPriority: event.target.value })}>
        <option value="">{t("common.default")}</option>
        {["LOW", "NORMAL", "HIGH", "URGENT"].map(priority =>
          <option key={priority} value={priority}>{t(`ticketsPage.priority.${priority}`)}</option>)}
      </select>
    </label>
    <label className="ui-label space-y-1">
      <span>{t("itsmPage.field.defaultCategory")}</span>
      <input className={UI_INPUT} maxLength={64} value={form.defaultCategory} onChange={event => edit({ defaultCategory: event.target.value })} />
    </label>
  </>;
}

export function ItsmConnectionForm({ onCreated, onClose, connection }: {
  /** Reads the connections again: the new or changed one is in the list. */
  onCreated: () => Promise<void> | void;
  /** Closes the form: after the connection is saved, or on Cancel (which asks first when something was typed). */
  onClose: () => void;
  /** Edit this connection instead of creating one. */
  connection?: ItsmConnectionRecord;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [form, setForm] = useState(() => (connection ? fieldsOf(connection) : EMPTY));
  // What the fields hold now, read when a save answers (the fields stay editable while it runs).
  const latest = useRef(form);
  useEffect(() => {
    latest.current = form;
  }, [form]);
  const { run, busyKey, error } = useAsyncAction();
  const busy = busyKey !== null;
  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });
  const edit = (patch: Partial<typeof EMPTY>) => {
    setDirty(true);
    setForm((current) => ({ ...current, ...patch }));
  };

  const create = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form.name.trim()) return;
    const submitted = form;
    if (connection) {
      await run("update", async () => {
        await api.patch(`/api/itsm/connections/${connection.id}`, buildItsmConnectionUpdate(connection, submitted));
        addToast("success", t("itsmPage.toast.updated"));
        if (connection.enabled && connection.direction === "inbound" && submitted.direction !== "inbound" && connection.outboundBacklog?.blocked) {
          addToast("warning", t("itsmPage.toast.reviewBacklog"));
        }
        await onCreated();
        setDirty(false);
        onClose();
      }, { fallback: t("itsmPage.form.updateError") });
      return;
    }
    await run("create", async () => {
      await api.post("/api/itsm/connections", {
        name: form.name.trim(),
        provider: form.provider,
        direction: form.direction,
        credentials: formCredentials(form),
        config: connectionConfig(form),
      });
      addToast("success", t("itsmPage.toast.created"));
      await onCreated();
      // The fields stay editable while saving. Unchanged since, the form closes; a next connection typed
      // meanwhile stays, with only what was sent cleared.
      const now = latest.current;
      if ((Object.keys(submitted) as (keyof typeof EMPTY)[]).every((key) => now[key] === submitted[key])) {
        setDirty(false);
        onClose();
        return;
      }
      const sentOrKept = (value: string, sent: string) => (value === sent ? "" : value);
      setForm((current) => ({
        ...current,
        name: sentOrKept(current.name, submitted.name),
        webhookUrl: sentOrKept(current.webhookUrl, submitted.webhookUrl),
        chatId: sentOrKept(current.chatId, submitted.chatId),
        webhookSecret: sentOrKept(current.webhookSecret, submitted.webhookSecret),
        botToken: sentOrKept(current.botToken, submitted.botToken),
      }));
    }, { fallback: t("itsmPage.form.error") });
  };

  const fields = (
    <form onSubmit={(event) => void create(event)} className="space-y-4">
      {error ? <Notice tone="danger" compact>{error}</Notice> : null}
      <fieldset disabled={Boolean(connection) && busy} className="grid min-w-0 gap-3 md:grid-cols-2">
        <label className="ui-label space-y-1">
          <span>{t("itsmPage.field.name")}</span>
          <input
            className={UI_INPUT}
            value={form.name}
            onChange={(e) => edit({ name: e.target.value })}
            placeholder={t("itsmPage.field.namePlaceholder")}
          />
        </label>
        <label className="ui-label space-y-1">
          <span>{t("itsmPage.field.provider")}</span>
          {/* The channel of an existing connection is fixed: its credentials and callbacks belong to it. */}
          <select className={UI_INPUT} value={form.provider} disabled={Boolean(connection)} onChange={(e) => edit({ provider: e.target.value as ItsmProvider })}>
            {PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {t(`itsmPage.provider.${p}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="ui-label space-y-1">
          <span>{t("itsmPage.field.direction")}</span>
          <select className={UI_INPUT} value={form.direction} onChange={(e) => edit({ direction: e.target.value as ItsmDirection })}>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {t(`itsmPage.direction.${d}`)}
              </option>
            ))}
          </select>
        </label>
        <div className="space-y-1">
          <label className="ui-label block space-y-1">
            <span>{t("itsmPage.field.workspace")}</span>
            <input className={UI_INPUT} value={form.workspace} onChange={(e) => edit({ workspace: e.target.value })} />
          </label>
          <p className="text-xs text-[var(--text-muted)]">{t("itsmPage.field.workspaceHint")}</p>
        </div>
        {form.provider !== "telegram" && (
          <div className="space-y-1 md:col-span-2">
            <label className="ui-label block space-y-1">
              <span>{t("itsmPage.field.webhookUrl")}</span>
              <input
                className={UI_INPUT}
                value={form.webhookUrl}
                onChange={(e) => edit({ webhookUrl: e.target.value })}
                placeholder={connection?.config.webhookConfigured ? t("itsmPage.field.keepPlaceholder") : "https://hooks.example.com/..."}
              />
            </label>
            {connection?.config.webhookConfigured ? (
              <p className="text-xs text-[var(--text-muted)]">
                {t("itsmPage.field.webhookUrlKeepHint", { host: connection.config.webhookHost ?? "***" })}
              </p>
            ) : null}
          </div>
        )}
        {form.provider === "telegram" && (
          <>
            <label className="ui-label space-y-1">
              <span>{t("itsmPage.field.botToken")}</span>
              {/* A secret: hidden while typed, and not kept by the browser's form history. */}
              <input
                type="password"
                autoComplete="new-password"
                className={UI_INPUT}
                value={form.botToken}
                onChange={(e) => edit({ botToken: e.target.value })}
                placeholder={connection?.hasCredentials ? t("itsmPage.field.keepPlaceholder") : undefined}
              />
            </label>
            <label className="ui-label space-y-1">
              <span>{t("itsmPage.field.chatId")}</span>
              <input className={UI_INPUT} value={form.chatId} onChange={(e) => edit({ chatId: e.target.value })} />
            </label>
          </>
        )}
        <div className="space-y-1 md:col-span-2">
          <label className="ui-label block space-y-1">
            <span>{t("itsmPage.field.webhookSecret")}</span>
            <input
              type="password"
              autoComplete="new-password"
              className={UI_INPUT}
              value={form.webhookSecret}
              onChange={(e) => edit({ webhookSecret: e.target.value })}
              placeholder={connection?.hasCredentials ? t("itsmPage.field.keepPlaceholder") : t("itsmPage.field.webhookSecretPlaceholder")}
            />
          </label>
          <p className="text-xs text-[var(--text-muted)]">
            {t(connection ? "itsmPage.field.webhookSecretKeepHint" : "itsmPage.field.webhookSecretHint")}
          </p>
        </div>
        {form.direction !== "outbound" && <InboundDefaults form={form} edit={edit} />}
        <CheckboxField
          checked={form.createOnInbound}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => edit({ createOnInbound: e.target.checked })}
          label={t("itsmPage.field.createOnInbound")}
          className="md:col-span-2"
        />
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <ActionButton type="submit" variant="primary" disabled={busy || !form.name.trim()}>
          {t(connection ? "itsmPage.form.save" : "itsmPage.form.submit")}
        </ActionButton>
        <ActionButton type="button" variant="secondary" disabled={busy} onClick={requestDiscard}>
          {t("common.cancel")}
        </ActionButton>
      </div>
      {discardDialog}
    </form>
  );
  if (!connection) return fields;
  return (
    <Dialog open size="lg" onClose={() => { if (!busy) requestDiscard(); }}
      title={t("itsmPage.edit.title", { name: connection.name })} description={t("itsmPage.edit.desc")}>
      {fields}
    </Dialog>
  );
}
