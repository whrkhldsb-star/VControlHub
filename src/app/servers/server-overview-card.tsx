"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useI18n } from "@/lib/i18n/use-locale";
import { ServerCardActions } from "./server-card-actions";
import { useServerDiagnostics } from "./use-server-diagnostics";
import { ActionButton } from "@/components/action-button";
import { Badge } from "@/components/ui-primitives";
import { Dialog } from "@/components/ui/dialog";
import { ServerConnectionAction } from "./server-connection-action";
import { directGatewayModeLabel, serverConnectionLabel } from "./server-labels";
import { directCommandHref, serverServicesHref } from "@/lib/ui/deep-links";
import type {
  ServerOverviewDetailsServer,
} from "./server-overview-details";

// Defer ServerCardActions/form wiring until the details portal expands.
const ServerOverviewDetails = dynamic(
  () => import("./server-overview-details").then((m) => m.ServerOverviewDetails),
  {
    ssr: false,
    loading: () => <div data-inset className="min-h-[240px]" aria-hidden />,
  },
);
const WindowsServerDetails = dynamic(
  () => import("./windows-server-details").then((m) => m.WindowsServerDetails),
  {
    ssr: false,
    loading: () => <div data-inset className="min-h-[240px]" aria-hidden />,
  },
);

type ServerOverviewCardProps = {
  server: ServerOverviewDetailsServer;
  openDetails?: boolean;
  canManageServers: boolean;
  canUseSshTerminal: boolean;
  /** The viewer may start commands: the details offer "Run a command" on this server. */
  canLaunchCommands?: boolean;
  /** Watched services that are down, by name: said under the live probe, with the way to the services page. */
  downServices?: readonly string[];
};

export function ServerOverviewCard({
  server,
  openDetails = false,
  canManageServers,
  canUseSshTerminal,
  canLaunchCommands = false,
  downServices,
}: ServerOverviewCardProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(openDetails);
  const [portalReady, setPortalReady] = useState(false);
  const closeGuard = useRef<((close: () => void) => void) | null>(null);
  const closeDialog = useCallback(() => {
    setExpanded(false);
  }, []);
  const openDialog = useCallback(() => {
    setExpanded(true);
  }, []);
  const requestClose = useCallback(() => {
    if (closeGuard.current) closeGuard.current(closeDialog);
    else closeDialog();
  }, [closeDialog]);
  // Probe transport per node type: Linux uses SSH metrics, Windows+AGENT uses
  // agent metrics (both via /monitor), and direct-mode Windows falls back to
  // the RDP reachability check — no SSH channel exists there, but the RDP
  // listener's TCP reachability is exactly what the status chip should show.
  const isWindowsProbe = server.operatingSystem === "WINDOWS" && server.managementMode !== "AGENT";
  const { diagnosticRun, runRealtimeDiagnostics } = useServerDiagnostics(
    server.id,
    server.enabled && (server.operatingSystem !== "WINDOWS" || server.managementMode === "AGENT" || isWindowsProbe),
    isWindowsProbe ? "rdp" : "monitor",
  );
  const directLabel = directGatewayModeLabel(server.directGateway?.enabled, t);
  const detailsId = `server-details-${server.id}`;
  const isWindows = server.operatingSystem === "WINDOWS";
  const windowsAgentMode = isWindows && server.managementMode === "AGENT";
  const windowsCertificate = server.rdpCertificateSha256
    ? t("serversPage.windows.certificatePinned")
    : server.rdpIgnoreCertificate
      ? t("serversPage.windows.certificateIgnored")
      : t("serversPage.windows.certificateDefault");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a portal needs the document
    setPortalReady(true);
  }, []);

  // Status badge reflects the latest live probe outcome instead of the static
  // "启用 · 待探测" placeholder. This is what the user expects after clicking
  // "运行实时探测" — they want to see the chip change to 在线/离线/检测中.
  let listHealthLabel: string;
  let listHealthToneClass: string;
  let listHealthDescription: string;
  if (!server.enabled) {
    listHealthLabel = t("serverOverviewCard.disabled");
    listHealthToneClass =
      "border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]";
    listHealthDescription =
      t("serverOverviewCard.disabledDescription");
  } else if (diagnosticRun.status === "loading") {
    listHealthLabel = t("serverOverviewCard.checking");
    listHealthToneClass =
      "border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info)]";
    listHealthDescription = t("serverOverviewCard.checkingDescription");
  } else if (diagnosticRun.status === "success") {
    listHealthLabel = `${t("serverOverviewCard.online")} · ${diagnosticRun.checkedAt.split(" ").pop() ?? ""}`.trim();
    listHealthToneClass =
      "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)] light:border-[var(--success-border)]";
    listHealthDescription =
      diagnosticRun.summary
        ? t("serverOverviewCard.lastProbeSuccessWithSummary", { summary: diagnosticRun.summary, checkedAt: diagnosticRun.checkedAt })
        : t("serverOverviewCard.lastProbeSuccess", { checkedAt: diagnosticRun.checkedAt });
  } else if (diagnosticRun.status === "error" && diagnosticRun.unmanageable) {
    listHealthLabel = t("serverOverviewCard.unmanageable");
    listHealthToneClass =
      "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)] light:border-[var(--warning-border)]";
    listHealthDescription = t("serverOverviewCard.unmanageableDescription", { message: diagnosticRun.message, checkedAt: diagnosticRun.checkedAt });
  } else if (diagnosticRun.status === "error") {
    listHealthLabel = t("serverOverviewCard.offline");
    listHealthToneClass =
      "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)] light:border-[var(--danger-border)]";
    listHealthDescription = t("serverOverviewCard.lastProbeFailed", { message: diagnosticRun.message, checkedAt: diagnosticRun.checkedAt });
  } else {
    listHealthLabel = isWindows
      ? t(windowsAgentMode && server.agent?.online ? "serversPage.windows.agentConnected" : "serversPage.windows.ready")
      : t("serverOverviewCard.enabledPendingProbe");
    listHealthToneClass = isWindows && server.agent?.online
      ? "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]"
      : "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)] light:border-[var(--warning-border)]";
    listHealthDescription = isWindows
      ? t(windowsAgentMode ? "serversPage.windows.agentCapabilities" : "serversPage.windows.capabilities")
      : t("serverOverviewCard.enabledPendingProbeDescription");
  }

  return (
    <article
      data-card
      data-server-card
      className="group relative overflow-hidden !p-0 transition-colors"
    >
      <div className="flex h-full flex-col p-4">
      {/* The status keeps the top-right corner of every card: the name, address and badges wrap beside it, and only
          a long status ("Enabled · RDP connectivity not verified") wraps inside its own half. */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full ring-2 ring-[var(--surface)] ${
                !server.enabled
                  ? "bg-[var(--text-disabled)]"
                  : diagnosticRun.status === "success"
                    ? "bg-[var(--success)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--success)_20%,transparent)]"
                    : diagnosticRun.status === "error" && !diagnosticRun.unmanageable
                      ? "bg-[var(--danger)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--danger)_20%,transparent)]"
                      : diagnosticRun.status === "loading"
                        ? "bg-[var(--info)] animate-pulse shadow-[0_0_0_3px_color-mix(in_srgb,var(--info)_20%,transparent)]"
                        : "bg-[var(--warning)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--warning)_20%,transparent)]"
              }`}
              aria-hidden="true"
            />
            <h2 className="ui-title-group overflow-hidden text-ellipsis whitespace-pre">
              {server.name}
            </h2>
          </div>
          <p className="mt-1.5 break-all font-mono text-xs text-[var(--text-muted)]" title={`${server.username}@${server.host}:${server.port}`}>
            {server.username}@{server.host}:{server.port}
          </p>
          {server.teamName || server.origin === "CUSTOMER" || server.profileLocked ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {server.teamName ? <Badge tone="neutral">{server.teamName}</Badge> : null}
              {server.origin === "CUSTOMER" ? <Badge tone="accent">{t("serverOverviewCard.originCustomer")}</Badge> : null}
              {server.profileLocked ? <Badge tone="neutral">{t("serverOverviewCard.originPlatform")}</Badge> : null}
            </div>
          ) : null}
        </div>
        <span
          role="status"
          aria-label={t("serverOverviewCard.realtimeStatusAria", { status: listHealthLabel })}
          title={listHealthDescription}
          className={`max-w-[55%] shrink-0 rounded-md border px-2 py-1 text-xs font-medium ${listHealthToneClass}`}
        >
          {diagnosticRun.status === "loading" ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-1.5 w-1.5 animate-ping rounded-full bg-current" aria-hidden="true" />
              {listHealthLabel}
            </span>
          ) : (
            listHealthLabel
          )}
        </span>
      </div>

      {downServices?.length ? (
        <Link data-card-down-services href={serverServicesHref(server.id)} className="mt-2 flex items-center break-words text-xs font-medium text-[var(--danger)] underline-offset-2 hover:underline max-lg:min-h-11 any-pointer-coarse:min-h-11">
          {t("serverOverviewDetails.watched.down", { names: downServices.join(t("common.listSeparator")) })}
        </Link>
      ) : null}

      <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-xs text-[var(--text-muted)]">
        {isWindows ? <>
          <CompactField label={t("serversPage.windows.os")} value="Windows" />
          <CompactField label={t("serversPage.windows.port")} value={String(server.port)} />
          <CompactField label={t("serversPage.windows.domain")} value={server.rdpDomain || t("serverOverviewCard.notConfigured")} />
          <CompactField label={t("serversPage.windows.certificate")} value={windowsCertificate} />
        </> : <>
        <CompactField label={t("serverOverviewCard.connection")} value={serverConnectionLabel(server, t)} />
        <CompactField
          label={t("serversPage.management.title")}
          value={server.managementMode === "AGENT"
            ? `${t("serversPage.management.agent")} · ${server.agent?.online ? t("serversPage.management.online") : t(server.hasSshCredential === false ? "serversPage.management.offlineAgentOnly" : "serversPage.management.offlineWithSsh")}`
            : t("serversPage.management.direct")}
        />
        <CompactField
          label={t("serverOverviewCard.key")}
          value={server.sshKey ? server.sshKey.name : t("serverOverviewCard.notConfigured")}
        />
        <CompactField label={t("serverOverviewCard.direct")} value={directLabel} />
        {server.pendingCommandCount > 0 ? (
          <CompactField
            label={t("serverOverviewCard.pendingApproval")}
            value={t("serverOverviewCard.pendingCount", { count: server.pendingCommandCount })}
          />
        ) : null}
        </>}
      </div>
      <p className="mt-4 flex-1 break-words text-xs leading-5 text-[var(--text-muted)]">
        {listHealthDescription}
      </p>

      <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--border-subtle)] pt-3">
        {isWindows && server.enabled && canUseSshTerminal ? (
          <ServerConnectionAction protocol="rdp" serverId={server.id} serverName={server.name} host={server.host} size="sm" block={false} />
        ) : null}
        {!isWindows && server.enabled && canUseSshTerminal && server.hasSshCredential !== false ? (
          <ServerCardActions
            terminalSize="sm" terminalBlock={false}
            serverId={server.id}
            serverName={server.name}
            host={server.host}
            port={server.port}
            operatingSystem={server.operatingSystem}
            username={server.username}
            connectionType={server.connectionType as "SSH_KEY" | "PASSWORD"}
            managementMode={server.managementMode}
            hasSshCredential={server.hasSshCredential}
            description={server.description ?? null}
            tags={server.tags ?? []}
            enabled={server.enabled}
            canManageServers={false}
            canUseSshTerminal={canUseSshTerminal}
          />
        ) : null}
        <ActionButton size="sm" variant="secondary"
          onClick={expanded ? requestClose : openDialog}
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-haspopup="dialog">
          {expanded ? t("serverOverviewCard.collapseDetails") : t("serverOverviewCard.viewDetails")}
        </ActionButton>
      </div>
      </div>

      {portalReady && expanded
        ? createPortal(
            <Dialog
              size="full"
              placement="top"
              backdrop="strong"
              open={expanded}
              onClose={requestClose}
              eyebrow={t("serverOverviewCard.eyebrow")}
              title={server.name}
              closeLabel={t("serverOverviewCard.collapseDetails")}
              panelProps={{ "data-server-details-modal": server.id }}
            >
                  {isWindows ? (
                    <WindowsServerDetails
                      closeGuard={closeGuard}
                      onConnect={closeDialog}
                      server={server}
                      canManageServers={canManageServers}
                      canUseSshTerminal={canUseSshTerminal}
                      detailsId={detailsId}
                      diagnosticRun={diagnosticRun}
                      onRunRealtimeDiagnostics={runRealtimeDiagnostics}
                      commandHref={canLaunchCommands ? directCommandHref({ serverId: server.id }) : undefined}
                    />
                  ) : (
                    <ServerOverviewDetails
                      closeGuard={closeGuard}
                      onConnect={closeDialog}
                      server={server}
                      canManageServers={canManageServers}
                      canUseSshTerminal={canUseSshTerminal}
                      directLabel={directLabel}
                      detailsId={detailsId}
                      diagnosticRun={diagnosticRun}
                      onRunRealtimeDiagnostics={runRealtimeDiagnostics}
                      commandHref={canLaunchCommands ? directCommandHref({ serverId: server.id }) : undefined}
                    />
                  )}
            </Dialog>,
            document.body,
          )
        : null}
    </article>
  );
}

function CompactField({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-[var(--text-muted)]">{label}</div>
      <div className="mt-1 break-words text-xs font-medium text-[var(--text-secondary)]">{value}</div>
    </div>
  );
}
