"use client";

import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import { api } from "@/lib/http/api-client";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { ResourceTimeoutError, useResourcePolling } from "@/lib/http/use-resource-polling";
import { useVisibleResourceKey } from "@/lib/hooks/use-visibility-interval";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { useAutoProbeSettings } from "./auto-probe-context";
import type { ServerOverviewDetailsProps } from "./server-overview-details";

const percent = z.number().min(0).max(100);
/** A check that could not read the server says whether its host answered the probe (`checkServerNow`). */
const failureSchema = z.object({
  error: z.string().min(1),
  errorKind: z.enum(["network", "ssh"]).optional(),
  probeStatus: z.enum(["ok", "failed"]).optional(),
});
const metricsSchema = z.object({
  cpu: z.object({ usagePercent: percent.nullable() }),
  memory: z.object({ usagePercent: percent }),
  disk: z.array(z.object({ mount: z.string(), usagePercent: percent })),
});
type DiagnosticRun = ServerOverviewDetailsProps["diagnosticRun"];

/** Probe transport: "monitor" fetches SSH/agent metrics; "rdp" TCP-checks the
 *  Windows RDP endpoint (direct-mode Windows nodes have no SSH metrics). */
export function useServerDiagnostics(serverId: string, enabled: boolean, mode: "monitor" | "rdp" = "monitor", manualOnly = false) {
  const { locale, t } = useI18n();
  const [diagnosticRun, setDiagnosticRun] = useState<DiagnosticRun>({ status: "idle" });
  const identity = `${serverId}:${enabled}:${mode}`;
  const [stateIdentity, setStateIdentity] = useState(identity);
  if (stateIdentity !== identity) {
    setStateIdentity(identity);
    setDiagnosticRun({ status: "idle" });
  }
  const reading = useRef<AbortSignal | null>(null);
  const { enabled: autoProbeEnabled, intervalSec, rdpEnabled, hydrated } = useAutoProbeSettings();
  // RDP reachability has its own preference gate; the manual button always runs.
  const autoProbeApplies = !manualOnly && autoProbeEnabled && (mode !== "rdp" || rdpEnabled);

  const automaticKey = useVisibleResourceKey(hydrated && autoProbeApplies && enabled ? identity : null);
  const checkedAt = () => formatDateTime(new Date(), locale);
  const { loading, refreshing, refresh } = useResourcePolling<DiagnosticRun>({
    key: enabled ? identity : null,
    enabled: automaticKey !== null,
    intervalSeconds: Math.max(5, intervalSec),
    timeoutMs: 20_000,
    fetcher: async (signal) => {
      reading.current = signal;
      if (mode === "rdp") {
        const response = await api.get<Response>(`/api/servers/${encodeURIComponent(serverId)}/rdp-probe`, {
          raw: true, cache: "no-store", signal,
        });
        const payload: unknown = await response.json().catch(() => null);
        const remoteError = z.object({ error: z.string().min(1) }).safeParse(payload);
        if (remoteError.success) throw new Error(remoteError.data.error);
        if (!response.ok) throw new Error(t("serverOverviewCard.monitorStatusReturned", { status: response.status }));
        const parsed = z.object({ reachable: z.boolean(), latencyMs: z.number().nullable() }).safeParse(payload);
        if (!parsed.success) throw new Error(t("serverOverviewCard.invalidMonitorResponse"));
        if (!parsed.data.reachable) throw new Error(t("serverOverviewCard.rdpUnreachable"));
        return { status: "success", checkedAt: checkedAt(), summary: t("serverOverviewCard.rdpReachableSummary", { latency: parsed.data.latencyMs ?? 0 }) };
      }
      const response = await api.get<Response>(`/api/servers/monitor?serverId=${encodeURIComponent(serverId)}`, {
        raw: true, cache: "no-store", signal,
      });
      const payload: unknown = await response.json().catch(() => null);
      const failure = failureSchema.safeParse(payload);
      if (failure.success) {
        return { status: "error", checkedAt: checkedAt(), message: failure.data.error, unmanageable: isUnmanageable({ enabled, ...failure.data }) };
      }
      if (!response.ok) throw new Error(t("serverOverviewCard.monitorStatusReturned", { status: response.status }));
      const parsed = metricsSchema.safeParse(payload);
      if (!parsed.success) throw new Error(t("serverOverviewCard.invalidMonitorResponse"));
      const { cpu, memory, disk } = parsed.data;
      const cpuDisplay = cpu.usagePercent ?? "—";
      // Two whole sentences: the disk part used to be a piece ("，磁盘 / 32%") glued on, and read "disk / 32%".
      const summary = disk[0]
        ? t("serverOverviewCard.resourceSummaryWithDisk", { cpu: cpuDisplay, memory: memory.usagePercent, mount: disk[0].mount, usage: disk[0].usagePercent })
        : t("serverOverviewCard.resourceSummary", { cpu: cpuDisplay, memory: memory.usagePercent });
      return { status: "success", checkedAt: checkedAt(), summary };
    },
    onSuccess: (result) => {
      reading.current = null;
      setDiagnosticRun(result);
    },
    onError: (error) => {
      reading.current = null;
      const message = error instanceof ResourceTimeoutError
        ? t("serverOverviewCard.realtimeProbeTimeout")
        : error instanceof Error ? error.message : t("serverOverviewCard.realtimeProbeFailed");
      setDiagnosticRun({ status: "error", checkedAt: checkedAt(), message });
    },
  });

  const runRealtimeDiagnostics = useCallback(async () => {
    // A click during an automatic probe uses that answer without queuing another probe.
    if (!enabled || (reading.current && !reading.current.aborted)) return;
    await refresh();
  }, [enabled, refresh]);

  return {
    diagnosticRun: loading || refreshing ? { status: "loading" as const } : diagnosticRun,
    runRealtimeDiagnostics,
  };
}
