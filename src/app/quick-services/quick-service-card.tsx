"use client";

import { useState } from "react";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { supportsCredentialReset } from "@/lib/quick-service/credential-reset";
import { Star } from "@/components/icons";
import { StatusBadge } from "@/components/status-badge";
import { buildQuickServiceAccessDescriptor } from "@/lib/quick-service/access-url";
import { useI18n } from "@/lib/i18n/use-locale";
import { Badge } from "@/components/ui-primitives";
import type { CatalogItem } from "./quick-services-shared";

const statusLabelKeys: Record<string, string> = {
  available: "qsPage.statusAvailable",
  // Queued by this page, not yet taken by the worker (the page's own status: the catalog has no row yet).
  queued: "qsPage.statusQueued",
  installing: "qsPage.statusInstalling",
  running: "qsPage.statusRunning",
  stopped: "qsPage.statusStopped",
  error: "qsPage.statusError",
};

/** An error longer than this (or on several lines) is clamped to two lines with a control to read it whole. */
const LONG_ERROR_CHARS = 90;

/** 3400000 → "340万" / "3.4M": a count for reading, in the page's language. */
function compactCount(value: number, locale: "zh" | "en"): string {
  return new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/** One app in the catalog or among the installed: its state, its address and what can be done with it. */
export function ServiceCard({
  item,
  tab,
  busy,
  installBlocked,
  pendingTaskHref,
  onInstall,
  onStart,
  onStop,
  onUpdate,
  onSync,
  onUninstall,
  onResetCredentials,
  onManage,
  dockerHref,
  accessHost,
  accessProtocol,
}: {
  item: CatalogItem;
  tab: string;
  busy: boolean;
  installBlocked?: boolean;
  /** The task of a queued job of this app that has not finished yet. */
  pendingTaskHref?: string;
  onInstall: () => void;
  onStart: () => void;
  onStop: () => void;
  onUpdate: () => void;
  onSync: () => void;
  onUninstall: () => void;
  /** Recreate the container with fresh sign-in secrets; offered only for apps where that takes effect. */
  onResetCredentials?: () => void;
  /**
   * An installed app outside the Installed tab (the recommended rail): open it where it is managed. Without it
   * such a card had no action at all.
   */
  onManage?: () => void;
  dockerHref?: string;
  accessHost: string;
  accessProtocol?: string;
}) {
  const { t, locale } = useI18n();
  const [confirmReset, setConfirmReset] = useState(false);
  const [errorExpanded, setErrorExpanded] = useState(false);
  const longError = Boolean(item.error && (item.error.length > LONG_ERROR_CHARS || item.error.includes("\n")));
  const canResetCredentials = Boolean(onResetCredentials) && supportsCredentialReset(item.slug)
    && (item.status === "running" || item.status === "stopped" || item.status === "error");
  const displayPort = item.port ?? item.defaultPort;
  const access = buildQuickServiceAccessDescriptor({
    port: item.port,
    defaultPort: item.defaultPort,
    browserHost: typeof window !== "undefined" ? window.location.hostname : null,
    configuredHost: accessHost,
    protocol: accessProtocol ?? (typeof window !== "undefined" ? window.location.protocol : null),
    path: item.path,
  });
  const isRemote = item.source !== "local";

  return (
    <div data-card className="flex flex-col gap-3 p-4 transition hover:bg-[var(--surface-elevated)]">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-2.5">
          <div>
            <h3 className="ui-title-group">{item.name}</h3>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">{item.image}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {isRemote && (
            <Badge tone="accent">
              {item.source}
            </Badge>
          )}
          <StatusBadge tone={item.status === "running" ? "success" : item.status === "error" ? "danger" : item.status === "installing" ? "warning" : item.status === "queued" ? "accent" : "neutral"} size="sm">
            {(statusLabelKeys[item.status] && t(statusLabelKeys[item.status] as string)) || item.status}
          </StatusBadge>
        </div>
      </div>

      {/* Description */}
      <p className="text-xs text-[var(--text-muted)] leading-relaxed line-clamp-2">{item.description}</p>

      {/* Meta */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
        <span>{t("qsPage.portLabel", { port: displayPort })}</span>
        {item.path && <span>{t("qsPage.pathLabel", { path: item.path })}</span>}
        {item.monthlyPulls != null && <span>{t("qsPage.monthlyPulls", { pulls: compactCount(item.monthlyPulls, locale) })}</span>}
        {item.stars != null && <span className="inline-flex items-center gap-1"><Star size={12} aria-hidden />{t("qsPage.stars", { stars: compactCount(item.stars, locale) })}</span>}
      </div>

      {/* Error message: two lines, and the rest on request (a Docker error often says why only at its end). */}
      {item.error && (
        <div className="rounded bg-[var(--danger-bg)] px-2 py-1 text-xs leading-5 text-[var(--danger)]">
          <p className={errorExpanded ? "whitespace-pre-wrap break-words" : "line-clamp-2 break-words"} data-testid="quick-service-card-error">{item.error}</p>
          {longError ? (
            <button
              type="button"
              className="mt-0.5 font-medium underline underline-offset-2"
              aria-expanded={errorExpanded}
              onClick={() => setErrorExpanded((open) => !open)}
            >
              {errorExpanded ? t("qsPage.errorCollapse") : t("qsPage.errorExpand")}
            </button>
          ) : null}
        </div>
      )}

      {/* Actions */}
      <div className="mt-auto flex min-h-9 flex-wrap items-center gap-2 pt-1">
        {/* While installing is blocked the button waits, disabled: the reason stands once above the catalog. */}
        {tab !== "installed" && item.status === "available" && (
          <ActionButton size="sm" variant="outline" onClick={onInstall} disabled={busy || installBlocked}
            aria-describedby={installBlocked ? "docker-status" : undefined}>
            {busy ? t("qsPage.installingLabel") : t("qsPage.installNow")}
          </ActionButton>
        )}
        {tab !== "installed" && item.status !== "available" && onManage && (
          <ActionButton size="sm" variant="secondary" onClick={onManage} aria-label={t("qsPage.manageInstalledAria", { name: item.name })}>
            {t("qsPage.manageInstalled")}
          </ActionButton>
        )}
        {tab === "installed" && item.status === "queued" && (
          <>
            <span className="text-xs text-[var(--text-muted)] animate-pulse">{t("qsPage.waitingForWorker")}</span>
            {pendingTaskHref ? <ButtonLink href={pendingTaskHref} size="sm" className="ml-auto">{t("qsPage.viewTask")}</ButtonLink> : null}
          </>
        )}
        {tab === "installed" && item.status !== "queued" && (
          <>
            {dockerHref && <ButtonLink href={dockerHref} size="sm">{t("qsPage.inspectContainers")}</ButtonLink>}
            {item.status === "running" && access && (
              <a
                href={access.url}
                target="_blank"
                rel="noreferrer"
                aria-label={t("qsPage.accessAria", { name: item.name, label: t(`qsPage.access.${access.mode}.label`) })}
                title={t(`qsPage.access.${access.mode}.description`)}
                data-action-button data-size="sm"
                data-variant="success-solid">
                {t("qsPage.access")}
              </a>
            )}
            {item.status === "running" && (
              <ActionButton size="sm" type="button" variant="secondary" onClick={onStop} disabled={busy}>
                {busy ? t("qsPage.busy") : t("qsPage.stop")}
              </ActionButton>
            )}
            {item.status === "stopped" && (
              <ActionButton size="sm" variant="success" onClick={onStart} disabled={busy}>
                {busy ? t("qsPage.busy") : t("qsPage.start")}
              </ActionButton>
            )}
            {item.status === "installing" && (
              <span className="text-xs text-[var(--warning)] animate-pulse">{t("qsPage.pullingImage")}</span>
            )}
            {busy && pendingTaskHref && item.status !== "installing" && (
              <ButtonLink href={pendingTaskHref} size="sm" variant="ghost">{t("qsPage.viewTask")}</ButtonLink>
            )}
            {item.status === "error" && (
              <ActionButton size="sm" type="button" variant="secondary" onClick={onSync} disabled={busy}>
                {t("qsPage.refreshStatus")}
              </ActionButton>
            )}
            {(item.status === "running" || item.status === "stopped" || item.status === "error") && (
              <ActionButton size="sm" type="button" variant="outline" onClick={onUpdate} disabled={busy}>
                {busy ? t("qsPage.busy") : t("qsPage.update")}
              </ActionButton>
            )}
            {canResetCredentials && (
              <ActionButton size="sm" type="button" variant="outline" onClick={() => setConfirmReset(true)} disabled={busy}>
                {t("qsPage.resetCredentials")}
              </ActionButton>
            )}
            <ActionButton size="sm" type="button" variant="danger" onClick={onUninstall} disabled={busy} className="ml-auto">
              {t("qsPage.uninstall")}
            </ActionButton>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmReset}
        title={t("qsPage.resetCredentialsTitle", { name: item.name })}
        description={t("qsPage.resetCredentialsDesc")}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("qsPage.resetCredentialsConfirm")}
        closeOnBackdrop={false}
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          onResetCredentials?.();
        }}
      />
    </div>
  );
}
