"use client";

/**
 * 异地备份 dry-run 按钮 — 调 /api/backups/offsite/dry-run,
 * 显示结果 (ok/disabled/config_invalid/s3_error)。
 */
import { useState, useTransition } from "react";

import { offsiteProblem, type OffsiteTest } from "@/lib/backup/offsite-status";
import { formatDateTime } from "@/lib/datetime/format";
import type { TFn } from "@/lib/i18n/core";
import { apiRequest } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage, refusalSentence } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { OffsiteIssue } from "./offsite-problem";

type DryRunState =
  | { kind: "idle" }
  | { kind: "running" }
  | (OffsiteTest & { diagnostic?: string; issues?: string[] })
  | { kind: "disabled" }
  | { kind: "error"; message: string };

export function OffsiteDryRunButton({ lastTest }: { lastTest?: OffsiteTest | null }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<DryRunState>(lastTest ?? { kind: "idle" });
  const [pending, startTransition] = useTransition();

  const run = () => {
    setState({ kind: "running" });
    startTransition(async () => {
      try {
        const res = await apiRequest<Response>("/api/backups/offsite/dry-run", {
          method: "POST",
          raw: true,
        });
        const time = new Date().toISOString();
        if (res.status === 422) {
          const body = (await res.json()) as { reason?: string; issues?: string[]; message?: unknown; error?: unknown };
          if (body.reason === "offsite_disabled") {
            setState({ kind: "disabled" });
          } else if (body.reason === "config_invalid") {
            setState({ kind: "config_invalid", issues: body.issues, time });
          } else {
            setState({ kind: "error", message: refusalText(body, res.status) });
          }
          return;
        }
        if (res.status === 502) {
          const body = (await res.json()) as { code?: string; message?: string; status?: number };
          const diagnostic = [body.code, body.status ? `HTTP ${body.status}` : "", body.message].filter(Boolean).join(" · ");
          setState({ kind: "s3_error", problem: offsiteProblem(diagnostic, body.status), diagnostic, time });
          return;
        }
        if (!res.ok) {
          // A refusal (no permission, too many requests, a failure): the server said why.
          const body = (await res.json().catch(() => null)) as { message?: unknown; error?: unknown } | null;
          setState({ kind: "error", message: refusalText(body, res.status) });
          return;
        }
        const body = (await res.json()) as { latencyMs?: number };
        setState({ kind: "ok", latencyMs: body.latencyMs ?? 0, time });
      } catch (err) {
        setState({ kind: "error", message: getErrorMessage(err, String(err)) });
      }
    });
  };

  const isRunning = pending || state.kind === "running";

  return (
    <div className="flex flex-col gap-2" data-component="offsite-dry-run">
      {"time" in state && <p className="text-xs">{t("backupsPage.offsite.lastTest", { time: formatDateTime(state.time, locale) })}</p>}
      {state.kind === "idle" && lastTest === null && (
        <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.offsite.dryRunNever")}</p>
      )}
      <StateView state={state} t={t} />
      <ActionButton size="sm" variant="outline"
        onClick={run}
        disabled={isRunning}
        data-action="offsite-dry-run">
        {isRunning ? t("backupsPage.offsite.dryRunning") : t("backupsPage.offsite.dryRunButton")}
      </ActionButton>
    </div>
  );
}

/** The sentence of an error answer, or its status when the body has none. */
function refusalText(body: unknown, status: number): string {
  return refusalSentence(body) || `HTTP ${status}`;
}

function StateView({
  state,
  t,
}: {
  state: DryRunState;
  t: TFn;
}) {
  if (state.kind === "idle") return null;
  if (state.kind === "running") {
    return <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.offsite.dryRunning")}</p>;
  }
  if (state.kind === "ok") {
    return (
      <Notice tone="success" compact>
        {t("backupsPage.offsite.dryRunOk", { latencyMs: state.latencyMs })}
      </Notice>
    );
  }
  if (state.kind === "disabled") {
    return (
      <Notice tone="warning" compact>
        {t("backupsPage.offsite.dryRunDisabled")}
      </Notice>
    );
  }
  if (state.kind === "config_invalid") {
    return (
      <Notice tone="warning" compact title={t("backupsPage.offsite.dryRunConfigInvalid")}>
        <ul className="list-disc pl-4">
          {state.issues?.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      </Notice>
    );
  }
  if (state.kind === "s3_error") {
    return (
      <Notice tone="danger" compact>
        <OffsiteIssue t={t} problem={state.problem} diagnostic={state.diagnostic} />
      </Notice>
    );
  }
  return (
    <Notice tone="danger" compact>
      {t("backupsPage.offsite.dryRunFailed", { message: state.message })}
    </Notice>
  );
}
