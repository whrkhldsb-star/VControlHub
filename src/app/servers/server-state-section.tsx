"use client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ExecutionEvidence } from "@/components/execution-evidence";
import { Badge, Notice } from "@/components/ui-primitives";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { useI18n } from "@/lib/i18n/use-locale";
import { dockerHref, folderHref, nodeStatusHref } from "@/lib/ui/deep-links";

import { commandStatusLine, serverConnectionLabel, serverEnabledLabel } from "./server-labels";
import { InfoRow } from "./server-overview-detail-sections";
import { WatchedServicesRow } from "./watched-services-row";
import type { ServerOverviewDetailsProps, ServerOverviewDetailsServer } from "./server-overview-details";

/** Where a server's details stand after its actions: how it is reached, whether it answers, and where the rest of it is. */
export function ServerStateSection({ server, diagnosticRun, onRunRealtimeDiagnostics }: Pick<ServerOverviewDetailsProps, "server" | "diagnosticRun" | "onRunRealtimeDiagnostics">) {
  const { t } = useI18n();
  const windows = server.operatingSystem === "WINDOWS";
  const online = Boolean(server.agent?.online);
  const channel = server.managementMode !== "AGENT"
    ? t(windows ? "serversPage.management.directWindows" : "serversPage.management.direct")
    : windows
      ? t(online ? "serversPage.windows.agentConnected" : "serversPage.windows.agentNotConnected")
      : `${t("serversPage.management.agent")} · ${t(online ? "serversPage.management.online" : server.hasSshCredential === false ? "serversPage.management.offlineAgentOnly" : "serversPage.management.offlineWithSsh")}`;
  const drives = [
    ...(server.storageNode ? [{ id: server.storageNode.id, name: server.storageNode.name }] : []),
    ...(server.fileDrives ?? []),
  ];
  return (
    <section data-inset className="p-3">
      <h3 className="ui-title-group mb-3">{t("serverOverviewDetails.section.state")}</h3>
      <div className="grid gap-2 text-sm">
        <InfoRow label={t("serverOverviewDetails.address")} value={`${server.username}@${server.host}:${server.port}`} />
        {windows ? null : <InfoRow label={t("serverOverviewDetails.connectionType")} value={serverConnectionLabel(server, t)} />}
        <InfoRow label={t("serversPage.management.title")} value={channel} />
        <InfoRow label={t("serverOverviewDetails.nodeStatus")} value={serverEnabledLabel(server.enabled, t)} />
      </div>
      <p className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{t("serverOverviewDetails.enabledMeaning")}</p>
      <WatchedServicesRow serverId={server.id} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ActionButton size="sm" variant="secondary" onClick={onRunRealtimeDiagnostics} loading={diagnosticRun.status === "loading"} disabled={diagnosticRun.status === "loading" || !server.enabled}>
          {diagnosticRun.status === "loading" ? t("serverOverviewDetails.diagnosing") : t("serverOverviewDetails.runRealtimeDiagnostics")}
        </ActionButton>
      </div>
      {diagnosticRun.status === "success" ? (
        <Notice tone="success" compact className="mt-3">{t("serverOverviewDetails.diagnosticSuccess", { summary: diagnosticRun.summary, checkedAt: diagnosticRun.checkedAt })}</Notice>
      ) : null}
      {diagnosticRun.status === "error" ? (
        <Notice tone={diagnosticRun.unmanageable ? "warning" : "danger"} compact className="mt-3">
          {t(diagnosticRun.unmanageable ? "serverOverviewCard.unmanageableDescription" : "serverOverviewDetails.diagnosticFailure", { message: diagnosticRun.message, checkedAt: diagnosticRun.checkedAt })}
        </Notice>
      ) : null}
      <nav aria-label={t("serverOverviewDetails.linksLabel", { name: server.name })} className="mt-3 flex flex-wrap gap-2">
        <ButtonLink size="sm" variant="ghost" href={nodeStatusHref(server.id)}>{t("serverOverviewDetails.link.metrics")}</ButtonLink>
        {drives.map((drive) => (
          <ButtonLink key={drive.id} size="sm" variant="ghost" href={folderHref(drive.id)}>
            {t("serverOverviewDetails.link.files")}{drives.length > 1 ? ` · ${drive.name}` : null}
          </ButtonLink>
        ))}
        {windows ? null : <ButtonLink size="sm" variant="ghost" href={dockerHref(server.id)}>{t("serverOverviewDetails.link.docker")}</ButtonLink>}
        <ButtonLink size="sm" variant="ghost" href={`/operation-tasks?q=${encodeURIComponent(server.name)}`}>{t("serverOverviewDetails.link.commands")}</ButtonLink>
      </nav>
      {(server.tags ?? []).length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-1.5">{(server.tags ?? []).map((tag) => <Badge key={tag}>#{tag}</Badge>)}</div>
      ) : null}
    </section>
  );
}

/** The commands that last ran on this server, with how each ended here. */
export function ServerLatestCommands({ commands }: { commands: ServerOverviewDetailsServer["latestCommands"] }) {
  const { t } = useI18n();
  return (
    <div>
      <h4 className="ui-title-caption mb-2">{t("serverOverviewDetails.latestCommands")}</h4>
      {commands.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">{t("serverOverviewDetails.noCommandRecords")}</p>
      ) : (
        <div className="space-y-2">
          {commands.map((command) => (
            <div key={command.id} data-tile className="p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-medium text-[var(--text-primary)]">{localizeRequestTitle(command.title, t)}</span>
                <span className="shrink-0 text-xs text-[var(--text-muted)]">
                  {command.initiatedByType === "ASSISTANT" ? t("serverOverviewDetails.assistant") : t("serverOverviewDetails.user")}
                </span>
              </div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {commandStatusLine(command.requestStatus, command.targetStatus, t)}
                <ExecutionEvidence target={command} translate={t} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
