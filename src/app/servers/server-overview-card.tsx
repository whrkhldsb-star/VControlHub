"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useCallback, useRef, useState } from "react";

import { replaceBrowserUrl } from "@/lib/browser-history";
import { useI18n } from "@/lib/i18n/use-locale";
import { useServerDiagnostics } from "./use-server-diagnostics";
import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { Dialog } from "@/components/ui/dialog";
import { ServerConnectionAction } from "./server-connection-action";
import { ServerTerminalButton } from "./server-terminal-button";
import { directGatewayModeLabel, serverConnectionLabel } from "./server-labels";
import { directCommandHref, serverServicesHref } from "@/lib/ui/deep-links";
import type { Tone } from "@/lib/ui/classes";
import type {
  ServerOverviewDetailsServer,
} from "./server-overview-details";

// The details bring the edit, transfer and delete forms: loaded when somebody opens them.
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

/** The dot beside the name, in the tone of the badge. */
const STATUS_DOT: Record<Tone, string> = {
  neutral: "bg-[var(--text-disabled)]",
  accent: "bg-[var(--accent)]",
  success: "bg-[var(--success)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--success)_20%,transparent)]",
  danger: "bg-[var(--danger)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--danger)_20%,transparent)]",
  info: "bg-[var(--info)] animate-pulse shadow-[0_0_0_3px_color-mix(in_srgb,var(--info)_20%,transparent)]",
  warning: "bg-[var(--warning)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--warning)_20%,transparent)]",
};

type ServerOverviewCardProps = {
  server: ServerOverviewDetailsServer;
  openDetails?: boolean;
  /** A deep link loaded only this server. Closing it restores the full filtered inventory. */
  onCloseDetails?: () => void;
  canManageServers: boolean;
  canUseSshTerminal: boolean;
  /** The viewer may start commands: the details offer "Run a command" on this server. */
  canLaunchCommands?: boolean;
  /** Watched services that are down, by name: said under the live probe, with the way to the services page. */
  downServices?: readonly string[];
};

function useServerDetailsDialog({ server, openDetails = false, onCloseDetails }: ServerOverviewCardProps) {
  const [expanded, setExpanded] = useState(openDetails);
  // A save can be the first server render that sees the locally opened detail URL.
  // Follow a change of deep link without remounting the editor and losing its result.
  const [linked, setLinked] = useState(openDetails);
  if (linked !== openDetails) {
    setLinked(openDetails);
    setExpanded(openDetails);
  }
  const closeGuard = useRef<((close: () => void) => void) | null>(null);
  const closeDialog = useCallback(() => {
    setExpanded(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get("serverId") !== server.id) return;
    url.searchParams.delete("serverId");
    replaceBrowserUrl(url.href);
    onCloseDetails?.();
  }, [onCloseDetails, server.id]);
  const openDialog = useCallback(() => {
    setExpanded(true);
    const url = new URL(window.location.href);
    url.searchParams.set("serverId", server.id);
    replaceBrowserUrl(url.href);
  }, [server.id]);
  const requestClose = useCallback(() => {
    if (closeGuard.current) closeGuard.current(closeDialog);
    else closeDialog();
  }, [closeDialog]);

  return { expanded, closeGuard, closeDialog, openDialog, requestClose };
}

export function ServerOverviewCard(props: ServerOverviewCardProps) {
  const { server, canManageServers, canUseSshTerminal, canLaunchCommands = false, downServices } = props;
  const { t } = useI18n();
  const { expanded, closeGuard, closeDialog, openDialog, requestClose } = useServerDetailsDialog(props);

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

  const state = liveState();

  /** What the last probe said, in the badge, in the dot beside the name and in the line under the fields. */
  function liveState(): { label: string; tone: Tone; description: string } {
    if (!server.enabled) return { label: t("serverOverviewCard.disabled"), tone: "neutral", description: t("serverOverviewCard.disabledDescription") };
    const run = diagnosticRun;
    switch (run.status) {
      case "loading":
        return { label: t("serverOverviewCard.checking"), tone: "info", description: t("serverOverviewCard.checkingDescription") };
      case "success":
        return {
          label: `${t("serverOverviewCard.online")} · ${run.checkedAt.split(" ").pop()}`, tone: "success",
          description: run.summary ? t("serverOverviewCard.lastProbeSuccessWithSummary", { summary: run.summary, checkedAt: run.checkedAt }) : t("serverOverviewCard.lastProbeSuccess", { checkedAt: run.checkedAt }),
        };
      case "error": {
        const said = { message: run.message, checkedAt: run.checkedAt };
        return run.unmanageable
          ? { label: t("serverOverviewCard.unmanageable"), tone: "warning", description: t("serverOverviewCard.unmanageableDescription", said) }
          : { label: t("serverOverviewCard.offline"), tone: "danger", description: t("serverOverviewCard.lastProbeFailed", said) };
      }
      default:
        if (!isWindows) return { label: t("serverOverviewCard.enabledPendingProbe"), tone: "warning", description: t("serverOverviewCard.enabledPendingProbeDescription") };
        return {
          label: t(windowsAgentMode && server.agent?.online ? "serversPage.windows.agentConnected" : "serversPage.windows.ready"),
          tone: server.agent?.online ? "success" : "warning",
          description: t(windowsAgentMode ? "serversPage.windows.agentCapabilities" : "serversPage.windows.capabilities"),
        };
    }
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
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ring-2 ring-[var(--surface)] ${STATUS_DOT[state.tone]}`} aria-hidden="true" />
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
        <StatusBadge role="status" tone={state.tone} title={state.description} className="max-w-[55%] whitespace-normal rounded-md py-1"
          aria-label={t("serverOverviewCard.realtimeStatusAria", { status: state.label })}>
          {diagnosticRun.status === "loading" ? <span className="inline-block h-1.5 w-1.5 animate-ping rounded-full bg-current" aria-hidden="true" /> : null}
          {state.label}
        </StatusBadge>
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
        {state.description}
      </p>

      <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--border-subtle)] pt-3">
        {isWindows && server.enabled && canUseSshTerminal ? (
          <ServerConnectionAction protocol="rdp" serverId={server.id} serverName={server.name} host={server.host} size="sm" block={false} />
        ) : null}
        {!isWindows && server.enabled && canUseSshTerminal && server.hasSshCredential !== false ? (
          <ServerTerminalButton server={server} />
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

      {expanded ? (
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
        </Dialog>
      ) : null}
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
