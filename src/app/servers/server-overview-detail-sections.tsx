"use client";

import Link from "next/link";
import { useState } from "react";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { getDirectGatewayHealthyNote } from "./direct-gateway-advice";
import { ActionButton } from "@/components/action-button";
import { Badge } from "@/components/ui-primitives";

export function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-3">
      <span className="w-[88px] shrink-0 text-xs text-[var(--text-muted)]">{label}</span>
      <span className="min-w-0 text-sm text-[var(--text-primary)] [overflow-wrap:anywhere]">{value}</span>
    </div>
  );
}

// OS dialect display + detect button
export function OsDialectSection({
  serverId,
  osDialect,
  osInfo,
}: {
  serverId: string;
  osDialect: string | null | undefined;
  osInfo: string | null | undefined;
}) {
  const { t } = useI18n();
  const [detecting, setDetecting] = useState(false);
  const [result, setResult] = useState<{ osInfo: string; dialect: { packageManager: string; serviceManager: string; distroName: string } | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleDetect() {
    setDetecting(true);
    setError(null);
    try {
      // A plain request: it throws the server's sentence for a refusal and a worded one when nothing answers.
      // Read by hand, an answer that was not JSON (a gateway's error page) was reported as a network error.
      const data = await api.post<NonNullable<typeof result>>(`/api/servers/${encodeURIComponent(serverId)}/detect-os`);
      setResult({ osInfo: data.osInfo, dialect: data.dialect });
    } catch (cause) {
      setError(getErrorMessage(cause, t("serverOverviewDetails.detectionFailed")));
    } finally {
      setDetecting(false);
    }
  }

  const displayInfo = result?.osInfo ?? osInfo;
  const displayDialect = result?.dialect;
  const hasDialect = displayDialect || osDialect;

  let parsedDialect: { packageManager?: string; serviceManager?: string; distroName?: string } | null = null;
  if (!displayDialect && osDialect) {
    try {
      parsedDialect = JSON.parse(osDialect);
    } catch {
      // ignore parse errors
    }
  }
  const pm = displayDialect?.packageManager ?? parsedDialect?.packageManager;
  const sm = displayDialect?.serviceManager ?? parsedDialect?.serviceManager;

  return (
    <div data-tile className="mt-2 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <span className="text-xs text-[var(--text-muted)]">{t("serverOverviewDetails.osDialect")}</span>
          <p className="mt-0.5 truncate text-sm text-[var(--text-primary)]">
            {displayInfo || t("serverOverviewDetails.osNotDetected")}
          </p>
        </div>
        <ActionButton size="sm" variant="outline"
          onClick={handleDetect}
          disabled={detecting} className="shrink-0">
          {detecting ? t("serverOverviewDetails.detecting") : t("serverOverviewDetails.detectOs")}
        </ActionButton>
      </div>
      {error ? (
        <p className="mt-1.5 text-xs text-[var(--danger)]">{error}</p>
      ) : null}
      {hasDialect && (pm || sm) ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {pm ? (
            <Badge>
              {t("serverOverviewDetails.packageManager")}{t("common.colon")}{pm}
            </Badge>
          ) : null}
          {sm ? (
            <Badge>
              {t("serverOverviewDetails.serviceManager")}{t("common.colon")}{sm}
            </Badge>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// Advice 项的 tone 决定背景与边框；emerald=safe / amber=warning / rose=danger
function adviceToneClass(tone: "success" | "warning" | "danger" | undefined) {
  if (tone === "success") {
    return "border-[var(--success-border)] bg-[var(--success-bg)] light:border-[var(--success-border)] light:bg-[var(--success-bg)]";
  }
  if (tone === "danger") {
    return "border-[var(--danger-border)] bg-[var(--danger-bg)] light:border-[var(--danger-border)] light:bg-[var(--danger-bg)]";
  }
  // amber (default) 与原版一致
  return "border-[var(--warning-border)] light:border-[var(--warning-border)] light:bg-[var(--warning-bg)]";
}

function adviceTitleClass(tone: "success" | "warning" | "danger" | undefined) {
  if (tone === "success") {
    return "text-[var(--success)] light:text-[var(--success)]";
  }
  if (tone === "danger") {
    return "text-[var(--danger)] light:text-[var(--danger)]";
  }
  return "text-[var(--warning)] light:text-[var(--warning)]";
}

function adviceBadgeClass(tone: "success" | "warning" | "danger" | undefined) {
  if (tone === "success") {
    return "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)] light:border-[var(--success-border)] light:text-[var(--success)]";
  }
  if (tone === "danger") {
    return "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)] light:border-[var(--danger-border)] light:text-[var(--danger)]";
  }
  return "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)] light:border-[var(--warning-border)] light:text-[var(--warning)]";
}

export function DirectGatewayHealthyDetail({
  t,
  statusLabel: dgLabel,
  publicUrl,
}: {
  t: (k: string, vars?: Record<string, string | number>) => string;
  statusLabel: string;
  publicUrl: string | null;
}) {
  return (
    <p data-testid="direct-gateway-healthy-note">
      {getDirectGatewayHealthyNote(t, { statusLabel: dgLabel, publicUrl })}
    </p>
  );
}

export function DirectGatewayAdviceList({
  t,
  advice,
}: {
  t: (k: string, vars?: Record<string, string | number>) => string;
  advice: Array<{
    title: string;
    detail: string;
    priority: "primary" | "secondary";
    href: string | null;
    hrefLabel?: string;
    // 风险等级 tone，决定色彩。undefined = 沿用 amber 默认
    tone?: "success" | "warning" | "danger";
  }>;
}) {
  if (advice.length === 0) return null;
  return (
    <ul
      role="list"
      aria-label={t("serverOverviewDetails.directGatewayRepairAdvice")}
      className="mt-1 space-y-1.5"
    >
      {advice.map((item, index) => (
        <li
          key={`${item.title}-${index}`}
          data-tone={item.tone ?? "warning"}
          className={`rounded-lg border px-2 py-1.5 ${adviceToneClass(item.tone)}`}
        >
          <div className={`flex flex-wrap items-baseline gap-1.5 text-xs font-medium leading-5 ${adviceTitleClass(item.tone)}`}>
            <span
              data-priority={item.priority}
              className={
                item.priority === "primary"
                  ? `rounded border px-1.5 py-0.5 text-xs ${adviceBadgeClass(item.tone)}`
                  : "rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-xs text-[var(--text-secondary)] light:border-[var(--border)]"
              }
            >
              {item.priority === "primary" ? t("serverOverviewDetails.recommendation") : t("serverOverviewDetails.reference")}
            </span>
            <span>{item.title}</span>
            {item.href && item.hrefLabel ? (
              <Link
                href={item.href}
                className="ml-auto text-[var(--text-secondary)] underline-offset-4 hover:underline light:text-[var(--accent)]"
                aria-label={item.hrefLabel}
              >
                {item.hrefLabel}
              </Link>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-5 text-[var(--text-muted)]">
            {item.detail}
          </p>
        </li>
      ))}
    </ul>
  );
}
