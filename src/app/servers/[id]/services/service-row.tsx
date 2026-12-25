"use client";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { RowActions, type RowAction } from "@/components/row-actions-menu";
import { IconBell } from "@/components/nav-icons";
import { StatusBadge } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ManagedService, ServiceAction, ServiceState } from "@/lib/server-services/types";
import type { ServiceWatchDto } from "@/lib/server-services/watch-types";
import { askAiHref, commandRequestHref } from "@/lib/ui/deep-links";
import type { TrackedServiceCommand } from "./use-service-commands";
import type { Tone } from "@/lib/ui/classes";

const TONES: Record<ServiceState, Tone> = {
  running: "success", exited: "neutral", stopped: "neutral", failed: "danger",
  restarting: "warning", starting: "info", stopping: "info", paused: "warning",
};

const KNOWN_RESULTS = new Set(["exit-code", "signal", "timeout", "core-dump", "watchdog", "start-limit-hit", "resources"]);

/** What a refusal in the server's own words asks of its owner. */
export function refusalHint(reason: string | undefined): string | null {
  if (!reason) return null;
  if (/\bsudo: (?:a password is required|a terminal is required|no tty present)|is not in the sudoers file|Interactive authentication required/i.test(reason)) return "serverServices.hint.sudo";
  if (/Access is denied|拒绝访问|PermissionDenied/i.test(reason)) return "serverServices.hint.protected";
  return null;
}

/** What the last press did, in the row: in progress, waiting for a person, or how it ended. */
function CommandLine({ entry, canAskAi, askHref, onLog }: { entry: TrackedServiceCommand; canAskAi: boolean; askHref: string; onLog?: () => void }) {
  const { t } = useI18n();
  const hint = entry.phase === "failed" ? refusalHint(entry.reason) : null;
  const tone = entry.phase === "done" ? "text-[var(--success)]" : entry.phase === "failed" || entry.phase === "rejected" ? "text-[var(--danger)]" : "text-[var(--text-secondary)]";
  const words = (() => {
    switch (entry.phase) {
      case "filing": return t("serverServices.progress.filing");
      case "running": return t(`serverServices.progress.${entry.action}`);
      case "waiting": return t("serverServices.progress.waiting");
      case "done": return t(`serverServices.progress.done.${entry.action}`);
      case "failed": return entry.reason ? t("serverServices.progress.failed", { reason: entry.reason }) : t("serverServices.progress.failedNoReason");
      case "rejected": return t("serverServices.progress.rejected");
      case "cancelled": return t("serverServices.progress.cancelled");
      case "unknown": return t("serverServices.progress.unknown");
      case "unfollowed": return t("serverServices.progress.notFollowed");
    }
  })();
  return (
    <div role="status" className={`mt-1 flex flex-wrap items-center gap-2 text-xs ${tone}`}>
      <span className="break-words">{words}</span>
      {hint ? <span className="break-words text-[var(--text-secondary)]">{t(hint)}</span> : null}
      {entry.commandId && (entry.phase === "waiting" || entry.phase === "failed" || entry.phase === "unknown" || entry.phase === "unfollowed")
        ? <ButtonLink size="xs" variant="ghost" href={commandRequestHref(entry.commandId)}>{t("serverServices.progress.viewRequest")}</ButtonLink> : null}
      {entry.phase === "failed" && entry.commandId ? (
        <>
          {onLog ? <ActionButton size="xs" variant="ghost" onClick={onLog}>{t("serverServices.action.log")}</ActionButton> : null}
          {canAskAi ? <ButtonLink size="xs" variant="ghost" href={askHref}>{t("serverServices.action.askAi")}</ButtonLink> : null}
        </>
      ) : null}
    </div>
  );
}

export function ServiceRow({ service, serverId, serverName, entry, canFile, canAskAi, onAction, onLog, watch, onWatch, watchBusy }: {
  service: ManagedService;
  serverId: string;
  serverName: string;
  entry: TrackedServiceCommand | undefined;
  canFile: boolean;
  canAskAi: boolean;
  onAction: (action: ServiceAction) => void;
  /** Absent for an account that may not read what commands and services print. */
  onLog?: () => void;
  /** Its mark ("tell me when it stops"), when it has one. */
  watch?: ServiceWatchDto;
  /** Absent where this account may not mark, and for the platform's own services (the offline rule covers them). */
  onWatch?: () => void;
  watchBusy?: boolean;
}) {
  const { t, locale } = useI18n();
  const busy = entry?.phase === "filing" || entry?.phase === "running";
  const actions = canFile ? service.actions : [];
  const askHref = askAiHref(entry?.phase === "failed" && entry.reason
    ? t("serverServices.askAiRefusedQuestion", { action: t(`serverServices.action.${entry.action}`), service: service.name, server: serverName, reason: entry.reason })
    : t("serverServices.askAiQuestion", { service: service.name, server: serverName }), serverId);
  const action = (name: ServiceAction): RowAction => ({ label: t(`serverServices.action.${name}`), onSelect: () => onAction(name), busy, danger: name === "stop" });
  const [primary, ...rest] = actions;
  const startup = service.startup === "boot" && service.delayed ? "bootDelayed" : service.startup;
  const facts = [
    t(`serverServices.startup.${startup}`),
    service.since ? t("serverServices.since", { time: formatDateTime(service.since, locale) }) : null,
    service.exitCode !== null ? t("serverServices.exitCode", { code: service.exitCode }) : null,
    service.result && service.result.startsWith("service-specific:") ? null
      : service.result ? (KNOWN_RESULTS.has(service.result) ? t(`serverServices.result.${service.result}`) : t("serverServices.result.other", { result: service.result })) : null,
    service.attention === "restart_loop" ? t("serverServices.restartLoop") : null,
    service.platformOwn ? t(/^vch-|agent/i.test(service.name) ? "serverServices.platformOwn" : "serverServices.platformItself") : null,
    service.platformNeeds ? t("serverServices.platformNeeds") : null,
  ].filter(Boolean);
  return (
    <li data-service={service.name} className="flex flex-col gap-2 border-b border-[var(--border)] px-4 py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:px-5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono text-sm text-[var(--text-primary)]">{service.name}</span>
          <StatusBadge tone={TONES[service.state]}>{t(`serverServices.state.${service.state}`)}</StatusBadge>
          {watch ? (
            <span className="inline-flex items-center text-[var(--accent)]" title={t("serverServices.watch.marked")}>
              <IconBell size={14} aria-hidden="true" />
              <span className="sr-only">{t("serverServices.watch.marked")}</span>
            </span>
          ) : null}
        </div>
        {service.description ? <p className="mt-0.5 break-words text-sm text-[var(--text-secondary)]">{service.description}</p> : null}
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">{facts.join(" · ")}</p>
        {watch?.resting ? <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{t("serverServices.watch.resting")}</p> : null}
        {entry ? <CommandLine entry={entry} canAskAi={canAskAi} askHref={askHref} onLog={onLog} /> : null}
      </div>
      <RowActions
        name={service.name}
        className="self-end sm:self-start"
        primary={primary ? { ...action(primary), danger: false } : undefined}
        items={[
          onWatch ? { label: t(watch ? "serverServices.watch.unmark" : "serverServices.watch.mark"), onSelect: onWatch, busy: watchBusy } : null,
          onLog ? { label: t("serverServices.action.log"), onSelect: onLog } : null,
          ...rest.map(action),
          service.state === "failed" && canAskAi ? { label: t("serverServices.action.askAi"), href: askHref } : null,
        ]}
      />
    </li>
  );
}
