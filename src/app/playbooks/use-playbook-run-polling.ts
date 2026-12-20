"use client";

import { useCallback, useEffect, useRef } from "react";

import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import type { PlaybookRunDto as RunSummary } from "@/lib/playbook/run-dto";
import { dryRunStepCounts, statusLabelFor } from "./playbook-types";

const RUN_POLL_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000, 180_000, 240_000, 300_000] as const;

/**
 * Follows a queued run until it ends, reading the playbook's run history at widening intervals, and says how it
 * ended. A run whose window passes without an end is reported as still unknown.
 */
export function usePlaybookRunPolling(refreshRuns: (playbookId: string) => Promise<RunSummary[]>) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const runPollTimersRef = useRef<Map<string, number>>(new Map());
  const runPollGenRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  const clearRunPolling = useCallback((pollKey?: string) => {
    const map = runPollTimersRef.current;
    const gens = runPollGenRef.current;
    if (pollKey) {
      const timer = map.get(pollKey);
      if (timer !== undefined) window.clearTimeout(timer);
      map.delete(pollKey);
      gens.set(pollKey, (gens.get(pollKey) ?? 0) + 1);
      return;
    }
    for (const timer of map.values()) window.clearTimeout(timer);
    map.clear();
    gens.clear();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRunPolling();
    };
  }, [clearRunPolling]);

  const isTerminalRunStatus = useCallback((status: string) => {
    return status === "completed" || status === "failed" || status === "cancelled";
  }, []);

  const startRunPolling = useCallback(
    (playbookId: string, runId: string, kind: "run" | "dry-run") => {
      const pollKey = `${playbookId}:${runId}`;
      clearRunPolling(pollKey);
      const gen = (runPollGenRef.current.get(pollKey) ?? 0) + 1;
      runPollGenRef.current.set(pollKey, gen);
      let attempt = 0;

      const isActive = () => mountedRef.current && runPollGenRef.current.get(pollKey) === gen;

      const scheduleNext = () => {
        if (!isActive()) return;
        if (attempt >= RUN_POLL_DELAYS_MS.length) {
          clearRunPolling(pollKey);
          addToast("info", t("playbooksPage.toast.pollTimeout"));
          return;
        }
        const delay = RUN_POLL_DELAYS_MS[attempt];
        attempt += 1;
        const timer = window.setTimeout(() => {
          void refreshRuns(playbookId)
            .then((runs) => {
              if (!isActive()) return;
              const target = runs.find((candidate) => candidate.id === runId);
              if (target && isTerminalRunStatus(target.status)) {
                clearRunPolling(pollKey);
                if (target.status === "cancelled") {
                  addToast("info", t("playbooksPage.toast.run", { status: statusLabelFor(t, target.status) }));
                } else if (kind === "dry-run") {
                  if (target.status === "failed") {
                    addToast("error", t("playbooksPage.toast.run", { status: statusLabelFor(t, target.status) }));
                  } else {
                    const counts = dryRunStepCounts(target);
                    addToast("success", t("playbooksPage.toast.dryRun", { ok: counts.ok, total: counts.total }));
                  }
                } else {
                  addToast(
                    target.status === "failed" ? "error" : "success",
                    t("playbooksPage.toast.run", { status: statusLabelFor(t, target.status) }),
                  );
                }
                return;
              }
              scheduleNext();
            })
            .catch(() => {
              if (!isActive()) return;
              scheduleNext();
            });
        }, delay);
        runPollTimersRef.current.set(pollKey, timer);
      };

      scheduleNext();
    },
    [addToast, clearRunPolling, isTerminalRunStatus, refreshRuns, t],
  );

  return { startRunPolling, clearRunPolling };
}
