import { ActionButton } from "@/components/action-button";
import { formatDateTime } from "@/lib/datetime/format";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";

type TimelineEvent = {
  id: string;
  at: string;
  type: string;
  title: string;
  detail?: string | null;
  actor?: string | null;
  meta?: Record<string, unknown> | null;
};

const SLA_BREACH_REASON = /^SLA breach: due (\S+)$/;

export type TimelineResponse = {
  nextCursor?: string | null;
  events: TimelineEvent[];
  related: {
    server: { id: string; name: string; host: string } | null;
    command: { id: string; title: string; command: string; status: string; createdAt: string } | null;
    reverseTickets: Array<{ id: string; title: string; status: string }>;
  };
};

export function TicketTimeline({
  timeline,
  timelineLoading,
  loadTimeline,
}: {
  timeline: TimelineResponse | null;
  timelineLoading: boolean;
  loadTimeline: (options: { cursor: string }) => Promise<void>;
}) {
  const { t, locale } = useI18n();

  const eventTypeLabel = (type: string) => {
    const key = `ticketsDetail.event.${type}`;
    const translated = t(key);
    return translated === key ? type : translated;
  };
  const codeLabel = (prefix: "status" | "priority", code: unknown) => {
    if (typeof code !== "string" || !code) return "";
    const key = `ticketsDetail.${prefix}.${code}`;
    const translated = t(key);
    return translated === key ? code : translated;
  };
  // The API ships English titles for machine consumers; the page builds its
  // own localized headline from the event type and metadata so a zh reader
  // never sees "Status OPEN → OPEN" or a raw server id.
  const eventTitle = (ev: TimelineEvent): string | null => {
    const meta = ev.meta ?? {};
    switch (ev.type) {
      case "ticket.created":
        return null;
      case "ticket.comment":
        return null;
      case "ticket.closed":
        return t("ticketsDetail.event.ticket.closed");
      case "ticket.linked_server":
        return t(meta.unlinked ? "ticketsDetail.timeline.unlinkedServer" : "ticketsDetail.timeline.linkedServer", {
          name: typeof meta.serverName === "string" ? meta.serverName : ev.detail ?? "",
        });
      case "ticket.status": {
        const changes: string[] = [];
        if (meta.fromStatus !== meta.toStatus && meta.toStatus) {
          changes.push(t("ticketsDetail.timeline.statusChanged", {
            from: codeLabel("status", meta.fromStatus),
            to: codeLabel("status", meta.toStatus),
          }));
        }
        if (meta.fromPriority !== meta.toPriority && meta.toPriority) {
          changes.push(t("ticketsDetail.timeline.priorityChanged", {
            from: codeLabel("priority", meta.fromPriority),
            to: codeLabel("priority", meta.toPriority),
          }));
        }
        if (meta.fromAssignee !== meta.toAssignee) {
          changes.push(t(meta.toAssignee ? "ticketsDetail.timeline.reassigned" : "ticketsDetail.timeline.unassigned"));
        }
        return changes.join(" · ") || t("ticketsDetail.event.ticket.status");
      }
      case "command.created":
        return t("ticketsDetail.timeline.commandRequest", {
          title: timeline?.related.command?.title ?? ev.title.replace(/^Command request: /, ""),
        });
      case "command.approval":
        return t(meta.approved ? "ticketsDetail.timeline.commandApproved" : "ticketsDetail.timeline.commandRejected");
      case "command.execution":
        return t("ticketsDetail.event.command.execution");
      case "command.target":
      case "command.status": {
        const status = getDomainStatusLabel(t, String(meta.status ?? ""));
        return typeof meta.serverName === "string" ? t("ticketsDetail.timeline.commandTarget", { name: meta.serverName, status }) : t("ticketsDetail.timeline.commandStatus", { status });
      }
      default:
        return ev.title;
    }
  };
  const eventDetail = (ev: TimelineEvent): string | null => {
    if (!ev.detail) return null;
    if (ev.type === "ticket.linked_server") return null;
    const sla = SLA_BREACH_REASON.exec(ev.detail);
    if (sla) {
      const due = Date.parse(sla[1]!);
      return t("ticketsDetail.timeline.slaBreach", {
        due: Number.isNaN(due) ? sla[1]! : formatDateTime(new Date(due).toISOString(), locale),
      });
    }
    return ev.detail;
  };

  return (
    <div data-card className="p-5">
      <h3 className="ui-title-group mb-1">{t("ticketsDetail.timelineTitle")}</h3>
      <p className="mb-3 text-xs text-[var(--text-muted)]">{t("ticketsDetail.timelineDesc")}</p>
      {timeline?.nextCursor && <ActionButton size="sm" disabled={timelineLoading} onClick={() => void loadTimeline({ cursor: timeline.nextCursor! })}>{t("ticketsDetail.loadEarlier")}</ActionButton>}
      {timelineLoading ? (
        <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.timelineLoading")}</p>
      ) : !timeline ? null : timeline.events.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.timelineEmpty")}</p>
      ) : (
        <ol className="relative space-y-0 border-l border-[var(--border-subtle)] pl-4">
          {timeline.events.map((ev) => (
            <li key={ev.id} className="relative pb-4">
              <span className="absolute -left-[1.3rem] top-1.5 h-2.5 w-2.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-bg)]" />
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                <span>{formatDateTime(ev.at, locale)}</span>
                <span className="rounded-full border border-[var(--border)] px-1.5 py-0.5">
                  {eventTypeLabel(ev.type)}
                </span>
                {ev.actor && <span>{ev.actor}</span>}
              </div>
              {(() => {
                // Not the words of the chip beside it over again ("工单关闭" · "工单关闭").
                const headline = eventTitle(ev);
                const title = headline === eventTypeLabel(ev.type) ? null : headline;
                const detail = eventDetail(ev);
                return (
                  <>
                    {title && <div className="mt-0.5 text-sm font-medium text-[var(--text-primary)]">{title}</div>}
                    {detail && (
                      <pre className={`${title ? "mt-1" : "mt-0.5"} whitespace-pre-wrap font-sans text-xs [overflow-wrap:anywhere] ${title ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"}`}>{detail}</pre>
                    )}
                  </>
                );
              })()}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
