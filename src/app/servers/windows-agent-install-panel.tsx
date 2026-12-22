"use client";

import { useEffect, useRef, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { StatusBadge } from "@/components/status-badge";
import { SubmitButton } from "@/components/submit-button";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { nativeWindowsAgentRelease } from "@/lib/server/agent/native-release";
import { WINDOWS_AGENT_VERSION, isAgentOutdated, isNativeAgentOutdated, isNativeAgentVersion, isScriptAgentVersion } from "@/lib/server/agent-version";
import { useServerForm } from "./use-server-form";

import { ActionButton } from "@/components/action-button";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { Copy } from "@/components/icons";
import { copyText } from "@/lib/ui/clipboard";

type Installer = "native" | "script";

/**
 * Windows nodes cannot be pushed an agent over SSH. This panel shows which Agent the server runs and lets an operator
 * fetch a one-time PowerShell install line: for the native vch-agent once this hub pins a published build, and for
 * the script Agent until its sunset. The script installer never replaces a native Agent. The candidate credential
 * replaces the active one only at handover.
 */
export function WindowsAgentInstallPanel({
  serverId,
  hub,
  agentOnline,
  agentVersion,
  agentLastSeenAt,
  agentLastError,
  canManageServers,
}: {
  serverId: string;
  hub?: { origin: string; local: boolean } | null;
  agentOnline: boolean;
  agentVersion: string | null;
  agentLastSeenAt: string | null;
  agentLastError: string | null;
  canManageServers: boolean;
}) {
  const { t, locale } = useI18n();
  const [state, formAction] = useServerForm("install-command");
  const [update, updateAction] = useServerForm("update-native-agent");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [expiredAt, setExpiredAt] = useState<string | null>(null);
  const expiresAt = state?.expiresAt;
  const expired = Boolean(expiresAt && expiresAt === expiredAt);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), Math.max(0, Date.parse(expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const [confirming, setConfirming] = useState<Installer | null>(null);
  const forms = { native: useRef<HTMLFormElement>(null), script: useRef<HTMLFormElement>(null) };
  const confirmedRef = useRef(false);
  const release = nativeWindowsAgentRelease();
  const outdated = isAgentOutdated(agentVersion, "windows");
  const nativeOutdated = isNativeAgentOutdated(agentVersion, release?.version);
  const offers: Installer[] = canManageServers ? [
    ...(release ? ["native" as const] : []),
    ...(!agentVersion || isScriptAgentVersion(agentVersion) ? ["script" as const] : []),
  ] : [];
  const running = !agentVersion ? t("serversPage.windows.agentNone")
    : isNativeAgentVersion(agentVersion) ? t("serversPage.windows.agentNative", { version: agentVersion })
      : isScriptAgentVersion(agentVersion) ? t("serversPage.windows.agentScript", { version: agentVersion }) : agentVersion;

  const installForm = (installer: Installer) => (
    <form
      ref={forms[installer]}
      action={formAction}
      onSubmit={(event) => {
        if (agentOnline && !confirmedRef.current) {
          event.preventDefault();
          setConfirming(installer);
          return;
        }
        confirmedRef.current = false;
        setCopyState("idle");
      }}
    >
      <input type="hidden" name="serverId" value={serverId} />
      <input type="hidden" name="installer" value={installer} />
      <SubmitButton size="sm" variant={installer === "native" ? "primary" : "secondary"} pendingLabel={t("common.loading")}>
        {t(release ? (installer === "native" ? "serversPage.windows.getNativeInstallCommand" : "serversPage.windows.getScriptInstallCommand") : "serversPage.windows.getInstallCommand")}
      </SubmitButton>
    </form>
  );

  const installation = <>
    {offers.length > 0 && <div className="space-y-2 text-xs leading-5">
      {hub && <p className="break-all">{t("serversPage.windows.hubDestination", { origin: hub.origin })}</p>}
      {(!hub || hub.local || !hub.origin.startsWith("https://")) && <Notice tone="warning" compact>
        {hub?.local && <p>{t("serversPage.windows.hubLocal")}</p>}
        <p>{t("serversPage.windows.hubConfiguration")}</p>
      </Notice>}
      {!release && canManageServers ? <p className="text-[var(--text-muted)]">{t("serversPage.windows.nativeUnpublished")}</p> : null}
      <p>{t("serversPage.windows.commandSecret")}</p>
      <p className="text-[var(--text-muted)]">{t("serversPage.windows.firstConnection")}</p>
    </div>}
    {expired && <p role="status" className="text-xs text-[var(--warning)]">{t("serversPage.windows.commandExpired")}</p>}
    {state?.installCommand && !expired && canManageServers ? (
      <div className="space-y-2">
        <p role="status" className="text-xs text-[var(--success)]">{state.success}</p>
        <p className="text-xs font-medium text-[var(--text-primary)]">{t("serversPage.windows.installCommandTitle")}</p>
        <p className="text-xs leading-5 text-[var(--text-muted)]">{t("serversPage.windows.installCommandHint")}</p>
        <code data-inset="" data-agent-install-command className="block max-h-32 overflow-y-auto break-all px-3 py-2 font-mono text-xs text-[var(--text-primary)]">
          {state.installCommand}
        </code>
        <ActionButton
          size="sm"
          variant="secondary"
          icon={<Copy aria-hidden />}
          onClick={() => {
            if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
              setExpiredAt(expiresAt);
              return;
            }
            void copyText(state.installCommand ?? "").then((copied) => {
              setCopyState(copied ? "copied" : "failed");
              if (copied) window.setTimeout(() => setCopyState("idle"), 2000);
            });
          }}
        >
          {copyState === "copied" ? t("serversPage.windows.installCommandCopied") : t("serversPage.windows.copyCommand")}
        </ActionButton>
        {copyState === "failed" ? <p role="alert" className="text-xs text-[var(--danger)]">{t("serversPage.windows.copyFailed")}</p> : null}
      </div>
    ) : offers.length > 0 ? (
      <div className="space-y-2">
        {agentOnline ? <p className="text-xs text-[var(--warning)]">{t("serversPage.windows.reissueWarning")}</p> : null}
        {release ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {offers.map(installer => (
              <div key={installer} data-tile data-agent-installer={installer} className="space-y-2 p-3 text-xs leading-5">
                <p className="font-medium text-[var(--text-primary)]">{t(installer === "native" ? "serversPage.windows.nativeChoice" : "serversPage.windows.scriptChoice")}</p>
                <p className="text-[var(--text-muted)]">{installer === "native" ? t("serversPage.windows.nativeChoiceHint", { version: release.version }) : t("serversPage.windows.scriptChoiceHint")}</p>
                {installForm(installer)}
              </div>
            ))}
          </div>
        ) : installForm("script")}
      </div>
    ) : null}
  </>;
  // A connected native Agent needs no install command, and updates itself: how to install one stays folded away.
  const settled = agentOnline && isNativeAgentVersion(agentVersion) && offers.length > 0 && !state?.installCommand && !expired;

  return (
    <div data-inset className="mt-4 space-y-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--text-primary)]">{t("serversPage.windows.agentStatus")}</span>
        <StatusBadge role="status" tone={agentOnline ? "success" : "warning"}>
          {t(agentOnline ? "serversPage.windows.agentConnected" : "serversPage.windows.agentNotConnected")}
        </StatusBadge>
      </div>

      <p className="text-xs text-[var(--text-muted)]">
        {t("serversPage.windows.currentAgent")}{t("common.colon")}{running}
        {agentVersion || agentLastSeenAt ? <> · {t("serversPage.agent.lastSeen")}{t("common.colon")}{agentLastSeenAt ? formatDateTime(agentLastSeenAt, locale) : t("serversPage.agent.never")}</> : null}
      </p>

      {outdated ? (
        <p className="text-xs text-[var(--warning)]">
          {t("serversPage.agent.outdated", { version: agentVersion ?? "", latest: WINDOWS_AGENT_VERSION })} {t("serversPage.windows.agentUpgradeHint", { latest: WINDOWS_AGENT_VERSION })}
        </p>
      ) : null}

      {nativeOutdated && canManageServers ? (
        <form action={updateAction} className="space-y-1.5 text-xs leading-5">
          <input type="hidden" name="serverId" value={serverId} />
          <p className="text-[var(--warning)]">{t("serversPage.windows.nativeOutdated", { latest: release?.version ?? "" })}</p>
          {/* The connected Agent fetches and checks its successor itself. One that is not connected needs the install command. */}
          {agentOnline ? <SubmitButton size="sm" pendingLabel={t("serversPage.windows.updating")}>{t("serversPage.windows.update", { latest: release?.version ?? "" })}</SubmitButton> : null}
          {update?.error ? <p role="alert" className="text-[var(--danger)]">{update.error}</p> : null}
        </form>
      ) : null}
      {update?.success ? <p role="status" className="text-xs text-[var(--success)]">{update.success}</p> : null}

      {agentLastError ? (
        <p className="break-words text-xs text-[var(--text-muted)]">
          {t("serversPage.windows.agentLastError")}{t("common.colon")}{agentLastError}
        </p>
      ) : null}

      {state?.error ? (
        <p role="alert" className="text-xs text-[var(--danger)]">{state.error}</p>
      ) : null}

      {state?.success && !state?.installCommand ? (
        <p role="status" className="text-xs text-[var(--success)]">{state.success}</p>
      ) : null}

      {settled ? <Disclosure variant="inset" title={t("serversPage.windows.reinstall")}><div className="space-y-2">{installation}</div></Disclosure> : installation}
      <ConfirmDialog
        open={confirming !== null}
        title={t("serversPage.windows.reissueConfirmTitle")}
        description={t("serversPage.windows.reissueWarning")}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("serversPage.windows.reissueConfirmAction")}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const form = confirming && forms[confirming].current;
          setConfirming(null);
          confirmedRef.current = true;
          form?.requestSubmit();
        }}
      />
    </div>
  );
}
