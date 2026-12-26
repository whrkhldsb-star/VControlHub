"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Notice } from "@/components/ui-primitives";
import { PageGuide } from "@/components/page-guide";
import { api } from "@/lib/http/api-client";
import { supportsInbound, supportsOutbound, type ItsmConnectionRecord, type ItsmEventRecord } from "@/lib/itsm/types";
import { labelOr, type TFn } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { useBrowserOrigin } from "@/lib/hooks/use-browser-origin";
import { formatDateTime } from "@/lib/datetime/format";
import { useToast } from "@/components/toast-provider";
import { getErrorMessage } from "@/lib/http/error-message";
import { EmptyState, ListPanel, ListRow, PageHeader, SurfacePanel } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { Activity, Check, Copy, LinkIcon, Plus } from "@/components/icons";
import Link from "next/link";
import { copyText } from "@/lib/ui/clipboard";

import { ItsmConnectionForm } from "./itsm-connection-form";

const eventLabel = (t: TFn, prefix: string, value: string) => labelOr(t, `${prefix}.${value}`, value);

/**
 * An outbound ticket delivery an operator can settle: the receiver's answer never arrived (`unknown`) or it
 * refused the event (`error`). Until it is settled, every later change of that ticket waits behind it.
 */
export function isSettleableEvent(event: Pick<ItsmEventRecord, "direction" | "status" | "ticketId">): boolean {
  return event.direction === "outbound" && Boolean(event.ticketId) && (event.status === "unknown" || event.status === "error");
}

type Props = {
  /** Page header; rendered here so the create command sits in its actions. */
  header: { eyebrow?: string; title: string; description?: string };
  initialConnections: ItsmConnectionRecord[];
  initialEvents: ItsmEventRecord[];
  /** Outbound deliveries waiting for an operator, oldest first; they may be older than the event log reaches. */
  initialAttention?: ItsmEventRecord[];
  canManage: boolean;
  publicBaseUrl: string;
};

function useItsmDeliveries({ initialConnections, initialEvents, initialAttention = [] }: Props) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [connections, setConnections] = useState(initialConnections);
  const [events, setEvents] = useState(initialEvents);
  const [attention, setAttention] = useState(() => initialAttention.slice(0, 100));
  const [hasMore, setHasMore] = useState(initialAttention.length > 100);
  const revision = useRef(0);
  const more = useAsyncAction();
  const loadMore = () => more.run("attention", async () => {
    const last = attention.at(-1);
    if (!last) return;
    const version = revision.current;
    const query = new URLSearchParams({ attention: "1", limit: "100", after: last.id, afterTime: last.createdAt });
    const data = await api.get<{ events: ItsmEventRecord[]; hasMore: boolean }>(`/api/itsm/events?${query}`);
    if (version !== revision.current) return;
    const seen = new Set(attention.map(event => event.id));
    setAttention([...attention, ...data.events.filter(event => !seen.has(event.id))]);
    setHasMore(data.hasMore);
  }, { fallback: t("itsmPage.toast.error"), onError: message => addToast("error", message) });
  const [settlingId, setSettlingId] = useState<string | null>(null);
  const reload = useCallback(async () => {
    const version = ++revision.current;
    try {
      const [connData, eventData, attentionData] = await Promise.all([
        api.get<{ connections?: ItsmConnectionRecord[] }>("/api/itsm/connections"),
        api.get<{ events?: ItsmEventRecord[] }>("/api/itsm/events?limit=30"),
        api.get<{ events?: ItsmEventRecord[]; hasMore?: boolean }>("/api/itsm/events?attention=1&limit=100"),
      ]);
      if (version !== revision.current) return;
      revision.current++;
      setHasMore(Boolean(attentionData.hasMore));
      if (Array.isArray(connData.connections)) setConnections(connData.connections);
      if (Array.isArray(eventData.events)) setEvents(eventData.events);
      if (Array.isArray(attentionData.events)) setAttention(attentionData.events);
    } catch (error) {
      addToast("error", getErrorMessage(error, t("itsmPage.toast.error")));
    }
  }, [addToast, t]);

  /**
   * Settle a delivery whose outcome is open. `received`: the other system has it, nothing is sent again.
   * Otherwise the event is queued once more. Either way the ticket's later events can move again.
   */
  const settle = async (event: ItsmEventRecord, received: boolean) => {
    if (settlingId) return;
    setSettlingId(event.id);
    try {
      await api.post("/api/itsm/events", { eventId: event.id, received });
      addToast("success", t(received ? "itsmPage.toast.markedReceived" : "itsmPage.toast.requeued"));
      await reload();
    } catch (error) {
      addToast("error", getErrorMessage(error, t("itsmPage.toast.settleFailed")));
      // A refusal usually means the event moved on meanwhile: show what it is now.
      await reload();
    } finally {
      setSettlingId(null);
    }
  };

  return { connections, events, attention, hasMore, more, loadMore, settlingId, settle, reload };
}

function ItsmEventFeed({ deliveries, canManage }: {
  deliveries: ReturnType<typeof useItsmDeliveries>;
  canManage: boolean;
}) {
  const { t, locale } = useI18n();
  const { connections, events, attention, hasMore, more, loadMore, settlingId, settle } = deliveries;

  // An event behind another unsettled one of its stream cannot be settled first: the API refuses it.
  const unsettledIds = new Set([...attention, ...events].filter(isSettleableEvent).map((event) => event.id));
  const waitsOnEarlier = (event: ItsmEventRecord) =>
    typeof event.payload.predecessor === "string" && unsettledIds.has(event.payload.predecessor);
  const connectionName = (id: string | null) => connections.find((row) => row.id === id)?.name ?? t("itsmPage.attention.unknownConnection");
  const receipt = (event: ItsmEventRecord) => event.externalId && (
    <div className="break-all text-xs text-[var(--text-muted)]">
      {t("itsmPage.events.externalId")}{t("common.colon")}<code className="select-all">{event.externalId}</code>
    </div>
  );
  const settleActions = (event: ItsmEventRecord) => {
    if (!canManage || !isSettleableEvent(event)) return null;
    const destination = connections.find(row => row.id === event.connectionId);
    const canResend = destination?.enabled && supportsOutbound(destination.direction);
    if (waitsOnEarlier(event)) {
      return <p className="mt-1 text-xs text-[var(--text-muted)]">{t("itsmPage.events.waitsOnEarlier")}</p>;
    }
    return (
      <div className="mt-1.5 flex flex-wrap gap-2">
        <ActionButton size="xs" variant="secondary" disabled={settlingId !== null} loading={settlingId === event.id}
          onClick={() => void settle(event, true)}>
          {t("itsmPage.action.markReceived")}
        </ActionButton>
        <ActionButton size="xs" variant="secondary" disabled={settlingId !== null || !canResend}
          onClick={() => void settle(event, false)}>
          {t("itsmPage.action.resend")}
        </ActionButton>
        {!canResend && <span className="text-xs text-[var(--text-muted)]">{t("itsmPage.events.outboundUnavailable")}</span>}
      </div>
    );
  };

  return (
    <>
      {attention.length > 0 ? (
        <section id="itsm-attention" className="scroll-mt-24 space-y-3">
          <Notice tone="warning" title={t("itsmPage.attention.title", { count: hasMore ? `${attention.length}+` : attention.length })}>
            {t("itsmPage.attention.body")}
          </Notice>
          <ListPanel title={t("itsmPage.attention.listTitle")} count={hasMore ? undefined : attention.length}>
            {attention.map((ev) => (
              <ListRow key={ev.id} className="text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <span>
                    {connectionName(ev.connectionId)} · {eventLabel(t, "itsmPage.eventType", ev.eventType)} · {eventLabel(t, "itsmPage.eventStatus", ev.status)}
                  </span>
                  <span className="text-xs text-[var(--text-muted)]">{formatDateTime(ev.createdAt, locale)}</span>
                </div>
                {ev.ticketId && (
                  <div className="text-xs text-[var(--text-muted)]">
                    {t("itsmPage.events.ticket")}{t("common.colon")}
                    <Link href={`/tickets/${ev.ticketId}`} className="text-[var(--accent)] underline-offset-2 hover:underline">{ev.ticketId}</Link>
                  </div>
                )}
                {ev.errorMessage && <div className="break-words text-xs text-[var(--danger)]">{ev.errorMessage}</div>}
                {receipt(ev)}
                {settleActions(ev)}
              </ListRow>
            ))}
          </ListPanel>
          {hasMore && <ActionButton loading={more.busyKey !== null} onClick={() => void loadMore()}>{t("common.loadMore")}</ActionButton>}
        </section>
      ) : null}

      <ListPanel
        title={t("itsmPage.events.title")}
        empty={events.length === 0 ? <EmptyState icon={<Activity size={20} />} title={t("itsmPage.events.empty")} /> : undefined}
        bodyClassName={events.length === 0 ? undefined : "max-h-96 overflow-auto"}
      >
        {events.map((ev) => (
          <ListRow key={ev.id} className="text-sm">
            <div className="flex flex-wrap justify-between gap-2">
              <span>
                {connectionName(ev.connectionId)} · {t(`itsmPage.direction.${ev.direction}`)} · {eventLabel(t, "itsmPage.eventType", ev.eventType)} · {eventLabel(t, "itsmPage.eventStatus", ev.status)}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                {formatDateTime(ev.createdAt, locale)}
              </span>
            </div>
            {ev.ticketId && (
              <div className="text-xs text-[var(--text-muted)]">{t("itsmPage.events.ticket")}{t("common.colon")}{ev.ticketId}</div>
            )}
            {ev.errorMessage && (
              <div className="text-xs text-[var(--danger)]">{ev.errorMessage}</div>
            )}
            {receipt(ev)}
          </ListRow>
        ))}
      </ListPanel>
    </>
  );
}

function useConnectionActions({ canManage, publicBaseUrl }: Props, reload: () => Promise<void>) {
  // Without a configured address the browser's own origin is shown; it is read after hydration, not during render.
  const browserOrigin = useBrowserOrigin();
  const baseUrlForInbound = publicBaseUrl || browserOrigin;
  const { t } = useI18n();
  const { addToast } = useToast();
  const [editing, setEditing] = useState<ItsmConnectionRecord | null>(null);
  // A delete or a switch at a time; a refused delete is said in the dialog that asked.
  const rowAction = useAsyncAction();
  const busy = rowAction.busyKey !== null;
  const deleteError = rowAction.error;
  const testing = useAsyncAction();
  const testingId = testing.busyKey;
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ItsmConnectionRecord | null>(null);
  // The form opens from the header (or the empty list) right under it; the connections come first otherwise.
  const [creating, setCreating] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeForm = useCallback(() => setCreating(false), []);
  const openForm = canManage && !creating ? () => setCreating(true) : undefined;

  useEffect(() => {
    if (creating) panelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [creating]);

  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  const copyInboundUrl = useCallback(async (id: string) => {
    const url = `${baseUrlForInbound}/api/itsm/inbound/${id}`;
    if (!(await copyText(url))) {
      addToast("error", t("itsmPage.toast.copyFailed"));
      return;
    }
    setCopiedId(id);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedId(null);
    }, 2000);
  }, [addToast, baseUrlForInbound, t]);

  const toastFailure = (message: string) => addToast("error", message);
  const remove = (row: ItsmConnectionRecord) => rowAction.run("delete", async () => {
    await api.delete(`/api/itsm/connections/${row.id}`);
    setPendingDelete(null);
    await reload();
    addToast("success", t("itsmPage.toast.deleted"));
  }, { fallback: t("itsmPage.toast.error") });

  const test = (id: string) => testing.run(id, async () => {
    const result = await api.post<{ ok?: boolean; error?: string }>(`/api/itsm/connections/${id}/test`, { message: "UI connectivity test" });
    await reload();
    if (result.ok) addToast("success", t("itsmPage.toast.testOk"));
    else addToast("error", result.error || t("itsmPage.toast.testFail"));
  }, { fallback: t("itsmPage.toast.testFail"), onError: toastFailure });

  const toggleEnabled = (row: ItsmConnectionRecord) => rowAction.run("toggle", async () => {
    await api.patch(`/api/itsm/connections/${row.id}`, { enabled: !row.enabled });
    await reload();
    if (!row.enabled && supportsOutbound(row.direction) && row.outboundBacklog?.blocked) {
      addToast("warning", t("itsmPage.toast.reviewBacklog"));
    }
  }, { fallback: t("itsmPage.toast.error"), onError: toastFailure });

  return {
    openForm, creating, panelRef, closeForm, busy, editing, setEditing, toggleEnabled, testingId, test,
    rowAction, pendingDelete, setPendingDelete, deleteError, remove, baseUrlForInbound, copiedId, copyInboundUrl,
  };
}

export function ItsmPageClient(props: Props) {
  const { header, canManage } = props;
  const { t } = useI18n();
  const deliveries = useItsmDeliveries(props);
  const { connections, reload } = deliveries;
  const {
    openForm, creating, panelRef, closeForm, busy, editing, setEditing, toggleEnabled, testingId, test,
    rowAction, pendingDelete, setPendingDelete, deleteError, remove, baseUrlForInbound, copiedId, copyInboundUrl,
  } = useConnectionActions(props, reload);

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
        <ButtonLink href="/tickets" size="sm" variant="secondary">
          {t("itsmPage.openTickets")}
        </ButtonLink>
        {openForm ? (
          <ActionButton icon={<Plus size={16} aria-hidden />} onClick={openForm}>
            {t("itsmPage.form.title")}
          </ActionButton>
        ) : null}
      </PageHeader>
      <PageGuide
        title={t("itsmPage.guide.title")}
        summary={t("itsmPage.guide.summary")}
        steps={[
          t("itsmPage.guide.step1"),
          t("itsmPage.guide.step2"),
          t("itsmPage.guide.step3"),
        ]}
      />

      {creating ? (
        <div ref={panelRef} className="scroll-mt-24">
          <SurfacePanel title={t("itsmPage.form.title")} description={t("itsmPage.form.desc")}>
            <ItsmConnectionForm onCreated={reload} onClose={closeForm} />
          </SurfacePanel>
        </div>
      ) : null}

      <ListPanel
        title={t("itsmPage.list.title")}
        count={connections.length}
        actions={
          <ActionButton size="sm" variant="ghost" onClick={() => void reload()}>
            {t("itsmPage.list.refresh")}
          </ActionButton>
        }
        empty={connections.length === 0 ? (
          <EmptyState
            icon={<LinkIcon size={20} />}
            title={t("itsmPage.list.empty")}
            action={openForm ? (
              <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={openForm}>
                {t("itsmPage.form.title")}
              </ActionButton>
            ) : undefined}
          />
        ) : undefined}
      >
        {connections.map((row) => (
          <ListRow key={row.id} className="space-y-2">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[var(--text-primary)]">{row.name}</span>
                  <StatusBadge tone={row.enabled ? "success" : "neutral"} size="sm">
                    {row.enabled ? t("itsmPage.status.enabled") : t("itsmPage.status.disabled")}
                  </StatusBadge>
                  {row.outboundBacklog && row.outboundBacklog.blocked > 0 ? (
                    <a href="#itsm-attention" data-testid={`itsm-backlog-${row.id}`}>
                      <StatusBadge tone="danger" size="sm">
                        {t("itsmPage.backlog.blocked", { count: row.outboundBacklog.blocked, queued: row.outboundBacklog.queued })}
                      </StatusBadge>
                    </a>
                  ) : null}
                </div>
                <p className="text-xs text-[var(--text-muted)]">
                  {t(`itsmPage.provider.${row.provider}`)} · {t(`itsmPage.direction.${row.direction}`)}
                </p>
                {/* The last delivery's failure, in its own line: it is what needs attention. */}
                {row.lastError ? <p className="break-words text-xs text-[var(--danger)]">{row.lastError}</p> : null}
              </div>
              {canManage && (
                <div className="flex flex-wrap gap-2">
                  <ActionButton size="sm" variant="secondary"
                    disabled={busy}
                    onClick={() => setEditing(row)}>
                    {t("itsmPage.action.edit")}
                  </ActionButton>
                  <ActionButton size="sm" variant="secondary"
                    disabled={busy}
                    onClick={() => void toggleEnabled(row)}>
                    {row.enabled ? t("itsmPage.action.disable") : t("itsmPage.action.enable")}
                  </ActionButton>
                  {row.enabled && supportsOutbound(row.direction) && (
                    <ActionButton size="sm" variant="secondary"
                      disabled={busy || testingId === row.id}
                      onClick={() => void test(row.id)}>
                      {testingId === row.id ? t("itsmPage.action.testing") : t("itsmPage.action.test")}
                    </ActionButton>
                  )}
                  <ActionButton size="sm" variant="danger"
                    disabled={busy}
                    onClick={() => { rowAction.clearError(); setPendingDelete(row); }}>
                    {t("itsmPage.action.delete")}
                  </ActionButton>
                </div>
              )}
            </div>
            {row.direction === "inbound" && (
              <p className="text-sm leading-5 text-[var(--text-secondary)]">{t("itsmPage.verifyInbound")}</p>
            )}
            {supportsInbound(row.direction) && (
              <div data-inset className="flex flex-wrap items-center justify-between gap-2 p-2 text-xs">
                <span className="min-w-0 flex-1 break-all font-mono">
                  {t("itsmPage.inboundUrl")}{t("common.colon")}{baseUrlForInbound}/api/itsm/inbound/{row.id}
                </span>
                <ActionButton
                  size="xs"
                  variant="ghost"
                  icon={copiedId === row.id ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                  onClick={() => void copyInboundUrl(row.id)}
                >
                  {copiedId === row.id ? t("itsmPage.action.copied") : t("itsmPage.action.copyInboundUrl")}
                </ActionButton>
              </div>
            )}
            {(row.config.webhookHost || row.config.webhookConfigured) && (
              <div className="break-all text-xs text-[var(--text-muted)]">
                {t("itsmPage.field.webhookUrl")}{t("common.colon")}{row.config.webhookHost ? `https://${row.config.webhookHost}/***` : "***"}
              </div>
            )}
          </ListRow>
        ))}
      </ListPanel>

      <ItsmEventFeed deliveries={deliveries} canManage={canManage} />

      {editing && <ItsmConnectionForm key={editing.id} connection={editing} onCreated={reload} onClose={() => setEditing(null)} />}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("itsmPage.confirm.deleteTitle")}
        description={
          pendingDelete
            ? t("itsmPage.confirm.delete", { name: pendingDelete.name })
            : ""
        }
        cancelLabel={t("common.cancel")}
        confirmLabel={t("itsmPage.action.delete")}
        busy={busy}
        error={deleteError}
        onCancel={() => {
          if (!busy) {
            setPendingDelete(null);
            rowAction.clearError();
          }
        }}
        onConfirm={() => {
          if (pendingDelete) void remove(pendingDelete);
        }}
        closeOnBackdrop={!busy}
      />
    </div>
  );
}
