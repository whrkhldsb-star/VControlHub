"use client";

/**
 * The composer's AI working mode switcher: three tiers, Manual / Auto / Full auto.
 *
 * A tier beyond the platform ceiling or the account's permissions stays visible with a lock and says why
 * (tooltip, and the hint line on focus or hover) instead of disappearing. When the mode in effect is lower than
 * the one chosen (a lowered ceiling, a revoked permission, an ended Full auto window) a badge says so, and
 * `AiModeCapBanner` explains a cap with the way to lift it. A legacy PLAN_ONLY conversation shows as Manual with a
 * "read-only plan" badge; choosing Manual moves it to ASSISTED.
 *
 * The hint line takes one line on wider screens; on a phone it is folded behind the info button so the composer
 * keeps its height and the transcript stays readable.
 */
import Link from "next/link";
import { useId, useState } from "react";

import { Badge, Notice } from "@/components/ui-primitives";
import { Info, Zap } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";

import {
  type AiCapabilities,
  AUTOMATION_TIERS,
  type AutomationMode,
  type EffectiveMode,
  type ModeCapNotice,
  tierOf,
} from "./ai-automation-mode";
import { modeLockMessage } from "./hooks/use-automation-mode";

export function LockGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

/** The hint that explains a mode, with the critical-command rule of this platform. */
export function modeHint(t: (key: string) => string, mode: AutomationMode, caps: AiCapabilities): string {
  if (mode === "FULL_AUTO" && caps.fullAutoAllowCritical) return t("aiPage.mode.FULL_AUTO.hintCritical");
  return t(`aiPage.mode.${mode}.hint`);
}

export function AiModeSwitcher({
  capabilities,
  requested,
  effective,
  hostingEnabled,
  busy = false,
  onRequestMode,
  className,
  inline = false,
}: {
  capabilities: AiCapabilities;
  requested: AutomationMode;
  effective: EffectiveMode;
  hostingEnabled: boolean;
  busy?: boolean;
  onRequestMode: (mode: AutomationMode) => void;
  className?: string;
  /**
   * Lay the parts out in the parent's wrapping row (the composer toolbar): the tiers and badges sit beside the pinned
   * servers, and the hint takes its own line at the end of the row.
   */
  inline?: boolean;
}) {
  const { t } = useI18n();
  const hintId = useId();
  // A locked mode explains itself while it is focused or hovered.
  const [explained, setExplained] = useState<AutomationMode | null>(null);
  // Phones fold the hint line away; the info button shows it.
  const [infoOpen, setInfoOpen] = useState(false);
  const label = (mode: AutomationMode) => t(`aiPage.mode.${mode}.label`);
  const explainedLock = explained ? modeLockMessage(t, explained, capabilities) : null;
  const automatic = effective.effective === "AUTO" || effective.effective === "FULL_AUTO";
  const hint = explainedLock
    ?? (!hostingEnabled
      ? t("aiPage.mode.hostingOff")
      : automatic && capabilities.aiCommandPolicy === "always"
        ? t("aiPage.mode.policyAlways")
        : modeHint(t, effective.effective, capabilities));
  const downgraded = hostingEnabled && effective.downgraded && effective.reasons.length > 0;
  // A stored PLAN_ONLY conversation (not a cap): it shows as Manual, read-only until Manual is chosen.
  // compat(remove by 2027-06-30): display badge for pre-unification PLAN_ONLY conversations
  const legacyPlan = hostingEnabled && !downgraded && effective.effective === "PLAN_ONLY";
  const selectedTier = tierOf(requested);

  return (
    <div data-ai-mode-switcher className={cn(inline ? "contents" : "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", className)}>
      <div
        role="group"
        aria-label={t("aiPage.mode.groupLabel")}
        aria-describedby={hintId}
        aria-busy={busy || undefined}
        data-hosting={hostingEnabled ? "on" : "off"}
        data-inset
        className={cn("inline-flex max-w-full shrink-0 gap-0.5 overflow-x-auto p-0.5", !hostingEnabled && "opacity-80")}
      >
        {AUTOMATION_TIERS.map((mode) => {
          const lock = modeLockMessage(t, mode, capabilities);
          const selected = hostingEnabled && mode === selectedTier;
          return (
            <button
              key={mode}
              type="button"
              data-mode={mode}
              aria-pressed={selected}
              aria-disabled={lock || busy ? "true" : undefined}
              aria-label={lock ? t("aiPage.mode.lockedAria", { mode: label(mode) }) : undefined}
              title={lock ?? modeHint(t, mode, capabilities)}
              onClick={() => {
                if (busy) return;
                onRequestMode(mode);
              }}
              onFocus={() => setExplained(lock ? mode : null)}
              onBlur={() => setExplained(null)}
              onMouseEnter={() => lock && setExplained(mode)}
              onMouseLeave={() => setExplained(null)}
              className={cn(
                "inline-flex min-h-[var(--control-height-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition",
                selected
                  ? mode === "FULL_AUTO"
                    ? "bg-[var(--surface)] text-[var(--danger)] shadow-[var(--shadow-sm)]"
                    : mode === "AUTO"
                      ? "bg-[var(--surface)] text-[var(--warning)] shadow-[var(--shadow-sm)]"
                      : "bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]",
                lock && "cursor-not-allowed opacity-60 hover:text-[var(--text-muted)]",
              )}
            >
              {lock ? <LockGlyph /> : mode === "FULL_AUTO" ? <Zap size={12} aria-hidden /> : null}
              <span>{label(mode)}</span>
            </button>
          );
        })}
      </div>
      {downgraded ? (
        <Badge tone="warning" data-effective-mode={effective.effective} className="max-w-full truncate">
          {t("aiPage.mode.effectiveWithReason", {
            mode: label(effective.effective),
            reason: t(`aiPage.mode.reason.${effective.reasons[0]}`),
          })}
        </Badge>
      ) : legacyPlan ? (
        <Badge tone="neutral" data-legacy-plan="" title={t("aiPage.mode.PLAN_ONLY.hint")}>
          {t("aiPage.mode.legacyPlanBadge")}
        </Badge>
      ) : null}
      <button
        type="button"
        data-mode-info=""
        aria-expanded={infoOpen}
        aria-controls={hintId}
        aria-label={t("aiPage.mode.infoToggle")}
        title={t("aiPage.mode.infoToggle")}
        onClick={() => setInfoOpen((open) => !open)}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-[var(--text-muted)] transition hover:text-[var(--text-primary)] sm:hidden"
      >
        <Info size={14} aria-hidden />
      </button>
      {/* A touch user needs to compare the modes before tapping one: Auto takes effect on the first tap. */}
      <p
        id={hintId}
        aria-live="polite"
        title={busy ? undefined : hint}
        data-mode-hint=""
        className={cn(
          "order-last min-w-0 basis-full text-[11px] leading-4 text-[var(--text-muted)]",
          infoOpen ? "max-h-[30dvh] space-y-1 overflow-y-auto text-xs" : "sm:truncate",
          infoOpen || explainedLock ? "block" : "hidden sm:block",
        )}
      >
        {busy ? t("aiPage.mode.saving") : infoOpen ? (
          <>
            {!hostingEnabled || effective.effective === "PLAN_ONLY" || capabilities.aiCommandPolicy === "always" ? (
              <span className="block">{capabilities.aiCommandPolicy === "always" && hostingEnabled ? t("aiPage.mode.policyAlways") : hint}</span>
            ) : null}
            {AUTOMATION_TIERS.map((mode) => (
              <span key={mode} className="block">
                <strong>{label(mode)}</strong>{" "}
                {modeLockMessage(t, mode, capabilities) ?? modeHint(t, mode, capabilities)}
              </span>
            ))}
            <span className="block">{t("aiPage.pins.hint")}</span>
          </>
        ) : hint}
      </p>
    </div>
  );
}

/**
 * Why the Auto / Full auto the conversation asked for is held back right now, and where that is changed: the approval
 * policy and the platform ceiling in the settings (a platform administrator gets the link), a customer or tag
 * override in its own section, a permission from an administrator.
 */
export function AiModeCapBanner({
  notice,
  isPlatformAdmin,
  onDismiss,
}: {
  notice: ModeCapNotice;
  isPlatformAdmin: boolean;
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  const label = (mode: AutomationMode) => t(`aiPage.mode.${mode}.label`);
  const text = t(`aiPage.modeBanner.${notice.reason}`, { mode: label(notice.mode), effective: label(notice.effective) });
  const href = notice.reason === "target_policy_ceiling" ? "/settings#approval-overrides" : "/settings#commandApproval";
  const linked = isPlatformAdmin && notice.reason !== "missing_permission";
  return (
    <Notice
      tone="warning"
      compact
      className="w-full basis-full"
      data-mode-cap={notice.reason}
      onDismiss={onDismiss}
      dismissLabel={t("common.close")}
    >
      <span>{text}</span>{" "}
      {linked ? (
        <Link href={href} className="font-medium text-[var(--accent)] underline underline-offset-2">
          {t(notice.reason === "target_policy_ceiling" ? "aiPage.modeBanner.overridesLink" : "aiPage.modeBanner.settingsLink")}
        </Link>
      ) : notice.reason !== "missing_permission" ? (
        <span>{t("aiPage.modeBanner.askAdmin")}</span>
      ) : null}
    </Notice>
  );
}
