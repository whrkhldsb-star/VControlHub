import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { CommandText } from "@/components/command-text";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { useI18n } from "@/lib/i18n/use-locale";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { linkTargetId, TicketLinkPicker, type TicketLinkCandidate } from "./ticket-link-picker";
import type { TimelineResponse } from "./ticket-timeline";

type LinkField = {
  input: string;
  setInput: (value: string) => void;
  pick: TicketLinkCandidate | null;
  setPick: (candidate: TicketLinkCandidate | null) => void;
};

export function TicketRelatedObjects({
  ticketId,
  timeline,
  canManage,
  saving,
  command,
  server,
  runLink,
  statusLabel,
}: {
  ticketId: string;
  timeline: TimelineResponse | null;
  canManage: boolean;
  saving: boolean;
  command: LinkField;
  server: LinkField;
  runLink: (body: Record<string, unknown>) => Promise<void>;
  statusLabel: (status: string) => string;
}) {
  const { t } = useI18n();
  const commandTarget = linkTargetId(command.pick, command.input);
  const serverTarget = linkTargetId(server.pick, server.input);

  return (
    <div data-card className="p-5">
      <h3 className="ui-title-group mb-1">{t("ticketsDetail.relatedTitle")}</h3>
      <p className="mb-3 text-xs text-[var(--text-muted)]">{t("ticketsDetail.relatedDesc")}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div data-inset className="p-3 text-xs">
          <div className="font-medium text-[var(--text-primary)]">{t("ticketsDetail.relatedCommand")}</div>
          {timeline?.related.command ? (
            <div className="mt-1 space-y-1 text-[var(--text-secondary)]">
              <div>{localizeRequestTitle(timeline.related.command.title, t)} · {getDomainStatusLabel(t, timeline.related.command.status)}</div>
              <CommandText command={timeline.related.command.command} />
              {/* Durable deep link to the approvals page so older completed commands resolve directly. */}
              <Link href={commandRequestHref(timeline.related.command.id)} className="text-[var(--accent)] underline-offset-2 hover:underline">
                {t("ticketsDetail.openCommand")}
              </Link>
            </div>
          ) : timeline ? (
            <div className="mt-1 text-[var(--text-muted)]">{t("ticketsDetail.relatedNone")}</div>
          ) : null}
          {canManage && (
            <div className="mt-2 flex flex-wrap gap-2">
              <TicketLinkPicker
                ticketId={ticketId}
                kind="command"
                ariaLabel={t("ticketsDetail.commandIdPlaceholder")}
                inputValue={command.input}
                onInputChange={(value) => { command.setInput(value); command.setPick(null); }}
                onPick={(candidate) => { command.setInput(candidate.label || candidate.id); command.setPick(candidate); }}
              />
              <ActionButton size="sm" variant="outline"
                disabled={saving || !commandTarget}
                onClick={() => void runLink({ action: "link_command", commandRequestId: commandTarget })}>
                {t("ticketsDetail.linkCommand")}
              </ActionButton>
              <ActionButton size="sm" variant="secondary"
                disabled={saving || !timeline?.related.command}
                onClick={() => void runLink({ action: "unlink_command" })}>
                {t("ticketsDetail.unlinkCommand")}
              </ActionButton>
            </div>
          )}
        </div>
        <div data-inset className="p-3 text-xs">
          <div className="font-medium text-[var(--text-primary)]">{t("ticketsDetail.relatedServer")}</div>
          {timeline?.related.server ? (
            <div className="mt-1 space-y-1 text-[var(--text-secondary)]">
              <div>{timeline.related.server.name} ({timeline.related.server.host})</div>
              {/* The server list filtered to this server: it reads `query`, and never read `highlight`. */}
              <Link href={`/servers?query=${encodeURIComponent(timeline.related.server.name)}`} className="text-[var(--accent)] underline-offset-2 hover:underline">
                {t("ticketsDetail.openServer")}
              </Link>
            </div>
          ) : timeline ? (
            <div className="mt-1 text-[var(--text-muted)]">{t("ticketsDetail.relatedNone")}</div>
          ) : null}
          {canManage && (
            <div className="mt-2 flex flex-wrap gap-2">
              <TicketLinkPicker
                ticketId={ticketId}
                kind="server"
                ariaLabel={t("ticketsDetail.serverIdPlaceholder")}
                inputValue={server.input}
                onInputChange={(value) => { server.setInput(value); server.setPick(null); }}
                onPick={(candidate) => { server.setInput(candidate.label || candidate.id); server.setPick(candidate); }}
              />
              <ActionButton size="sm" variant="outline"
                disabled={saving || !serverTarget}
                onClick={() => void runLink({ action: "link_server", serverId: serverTarget })}>
                {t("ticketsDetail.linkServer")}
              </ActionButton>
              <ActionButton size="sm" variant="secondary"
                disabled={saving || !timeline?.related.server}
                onClick={() => void runLink({ action: "unlink_server" })}>
                {t("ticketsDetail.unlinkServer")}
              </ActionButton>
            </div>
          )}
        </div>
      </div>
      {timeline?.related.reverseTickets && timeline.related.reverseTickets.length > 0 && (
        <div className="mt-3 text-xs">
          <div className="mb-1 font-medium text-[var(--text-primary)]">{t("ticketsDetail.reverseTickets")}</div>
          <ul className="space-y-1">
            {timeline.related.reverseTickets.map((rt) => (
              <li key={rt.id}>
                <Link href={`/tickets/${rt.id}`} className="text-[var(--accent)] underline-offset-2 hover:underline">
                  {rt.title} · {statusLabel(rt.status)}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
