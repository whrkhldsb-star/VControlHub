import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { ActionButton } from "@/components/action-button";
import { CountBadge } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { registerActiveWork } from "@/lib/forms/active-work-guard";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import type { Ticket, TicketComment } from "./ticket-detail-client";
import { TicketCustomer } from "../ticket-customer";

/** A comment an ITSM system sent is stored with this English mark in front; the page shows a badge instead. */
const ITSM_INBOUND_PREFIX = "[ITSM inbound] ";

function splitItsmInbound(body: string): { fromItsm: boolean; body: string } {
  return body.startsWith(ITSM_INBOUND_PREFIX) ? { fromItsm: true, body: body.slice(ITSM_INBOUND_PREFIX.length) } : { fromItsm: false, body };
}

export function TicketComments({
  ticket,
  setTicket,
  saving,
  runSave,
  loadTimeline,
  reportFailure,
}: {
  ticket: Ticket;
  setTicket: Dispatch<SetStateAction<Ticket>>;
  /** The ticket page saves one change at a time: a comment waits for the others and they for it. */
  saving: boolean;
  runSave: ReturnType<typeof useAsyncAction>["run"];
  loadTimeline: () => Promise<void>;
  reportFailure: (message: string) => void;
}) {
  const { t, locale } = useI18n();
  const [comment, setComment] = useState("");
  const [commentError, setCommentError] = useState<string | null>(null);
  const earlier = useAsyncAction();
  const commentsLoading = earlier.busyKey !== null;

  useEffect(() => {
    if (!comment.trim()) return;
    return registerActiveWork("dirtyForm", 1);
  }, [comment]);

  const loadEarlierComments = (cursor: string) => earlier.run("earlier", async () => {
    const data = await api.get<{ ticket: Ticket }>(`/api/tickets/${ticket.id}?cursor=${encodeURIComponent(cursor)}`);
    setTicket(prev => prev.nextCursor !== cursor ? prev : { ...prev, comments: [...data.ticket.comments, ...prev.comments], nextCursor: data.ticket.nextCursor });
  }, { fallback: t("common.requestFailed"), onError: reportFailure });

  const addComment = async () => {
    const submitted = comment.trim();
    if (!submitted) return;
    setCommentError(null);
    await runSave("comment", async () => {
      const data = await api.post<{ comment: TicketComment }>(`/api/tickets/${ticket.id}`, { body: submitted });
      setTicket((prev) => ({
        ...prev,
        comments: [...prev.comments, data.comment],
        updatedAt: new Date().toISOString(),
      }));
      // Only what was sent: the box stays editable while sending, and a next
      // draft typed meanwhile is the user's, not part of this comment.
      setComment((current) => (current.trim() === submitted ? "" : current));
      await loadTimeline();
    }, { fallback: t("ticketsDetail.error.replyFailed"), onError: setCommentError });
  };

  return (
    <div data-card className="p-5">
      <div className="mb-4 flex items-center gap-2">
        <h3 className="ui-title-group">{t("ticketsDetail.commentsTitle")}</h3>
        <CountBadge>{ticket.comments.length}</CountBadge>
      </div>
      {ticket.nextCursor && <ActionButton size="sm" disabled={commentsLoading} onClick={() => void loadEarlierComments(ticket.nextCursor!)}>{t("ticketsDetail.loadEarlier")}</ActionButton>}
      {ticket.comments.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.commentsEmpty")}</p>
      ) : (
        <div className="space-y-3">
          {ticket.comments.map((c) => {
            const inbound = splitItsmInbound(c.body);
            return (
              <div key={c.id} data-inset className="p-4">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
                    {c.author.displayName || c.author.username}
                    {inbound.fromItsm ? <StatusBadge tone="info">{t("ticketsDetail.comment.fromItsm")}</StatusBadge> : null}
                  </span>
                  <span className="text-xs text-[var(--text-muted)]">{formatDateTime(c.createdAt, locale)}</span>
                </div>
                <p className="whitespace-pre-wrap text-sm leading-6 text-[var(--text-secondary)]">{inbound.body}</p>
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-4 space-y-2">
        <TicketCustomer id="replyCustomer" name={ticket.customerName} />
        <label htmlFor="ticketComment" className="sr-only">{t("ticketsDetail.commentAria")}</label>
        <textarea id="ticketComment" aria-describedby={ticket.customerName !== undefined ? "replyCustomer" : undefined} value={comment} onChange={(e) => { setComment(e.target.value); if (commentError) setCommentError(null); }} placeholder={t("ticketsDetail.commentPlaceholder")}
          rows={3}
          className={`${UI_INPUT} resize-none px-4 py-3`} />
        {commentError ? (
          <Notice tone="danger" compact onDismiss={() => setCommentError(null)} dismissLabel={t("common.close")}>
            {commentError}
          </Notice>
        ) : null}
        <ActionButton type="button" variant="primary" onClick={addComment} disabled={saving || !comment.trim()}>
          {saving ? t("ticketsDetail.commentSubmitting") : t("ticketsDetail.commentSubmit")}
        </ActionButton>
      </div>
    </div>
  );
}
