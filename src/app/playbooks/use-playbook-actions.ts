"use client";

import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { PlaybookRunDto as RunSummary } from "@/lib/playbook/run-dto";
import { dryRunStepCounts, statusLabelFor, type SerializedPlaybook } from "./playbook-types";

/** What can be done to a playbook from its card: run, dry-run, stop a run, claim, switch and delete. */
export function usePlaybookActions({ setRunsByPlaybook, startRunPolling, clearRunPolling, refreshRuns, refresh, setPendingDelete }: {
  setRunsByPlaybook: Dispatch<SetStateAction<Record<string, RunSummary[]>>>;
  startRunPolling: (playbookId: string, runId: string, kind: "run" | "dry-run") => void;
  clearRunPolling: (pollKey?: string) => void;
  refreshRuns: (playbookId: string) => Promise<RunSummary[]>;
  refresh: () => Promise<void>;
  setPendingDelete: (playbook: SerializedPlaybook | null) => void;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  // A refused deletion is said in its dialog; every other action answers with a toast, where the click was.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  // The run each playbook last started from this page: its card opens the history on it.
  const [startedRuns, setStartedRuns] = useState<Record<string, string>>({});

  const handleTrigger = useCallback(
    async (id: string, kind: "run" | "dry-run") => {
      const actionKey = `${kind}:${id}`;
      setBusyAction(actionKey);
      try {
        const result = await api.post<{ run: RunSummary }>(`/api/playbooks/${id}/${kind}`);
        const run = result.run;
        setStartedRuns((prev) => ({ ...prev, [id]: run.id }));
        setRunsByPlaybook((prev) => ({
          ...prev,
          [id]: [run, ...(prev[id] ?? [])].slice(0, 5),
        }));
        if (run.status === "queued" || run.status === "running") {
          // Durable worker finishes asynchronously; poll this specific run until terminal or max window.
          startRunPolling(id, run.id, kind);
        }
        if (kind === "dry-run") {
          if (run.status === "queued" || run.status === "running") {
            addToast("success", t("playbooksPage.toast.dryRunQueued"));
          } else if (run.status === "failed" || run.status === "cancelled") {
            // Do not celebrate a failed/cancelled dry-run as success (false-success UX).
            addToast(
              "error",
              t("playbooksPage.toast.run", { status: statusLabelFor(t, run.status) }),
            );
          } else {
            const counts = dryRunStepCounts(run);
            addToast(
              "success",
              t("playbooksPage.toast.dryRun", { ok: counts.ok, total: counts.total }),
            );
          }
        } else if (run.status === "queued" || run.status === "running") {
          addToast(
            "success",
            t("playbooksPage.toast.runQueued", { status: statusLabelFor(t, run.status) }),
          );
        } else {
          addToast(
            run.status === "failed" ? "error" : "success",
            t("playbooksPage.toast.run", { status: statusLabelFor(t, run.status) }),
          );
        }
      } catch (err) {
        addToast("error", getErrorMessage(err, t(kind === "dry-run" ? "playbooksPage.error.dryRun" : "playbooksPage.error.run")));
      } finally {
        setBusyAction((prev) => (prev === actionKey ? null : prev));
      }
    },
    [addToast, setRunsByPlaybook, startRunPolling, t],
  );


  const handleCancelRun = useCallback(
    async (playbook: SerializedPlaybook, run: RunSummary) => {
      const actionKey = `cancel-run:${run.id}`;
      setBusyAction(actionKey);
      try {
        await api.post(`/api/playbooks/${playbook.id}/runs/${run.id}/cancel`);
        // The poll for this run would otherwise announce "cancelled" as its own result a moment later.
        clearRunPolling(`${playbook.id}:${run.id}`);
        addToast("success", t("playbooksPage.toast.runStopped", { name: playbook.name }));
      } catch (err) {
        addToast("error", getErrorMessage(err, t("playbooksPage.error.stopRun")));
      } finally {
        setBusyAction((prev) => (prev === actionKey ? null : prev));
        // Either way the history is read again: a refusal usually means the run had just finished.
        void refreshRuns(playbook.id).catch(() => undefined);
      }
    },
    [addToast, clearRunPolling, refreshRuns, t],
  );

  const handleClaim = useCallback(
    async (playbook: SerializedPlaybook) => {
      const actionKey = `claim:${playbook.id}`;
      setBusyAction(actionKey);
      try {
        await api.patch(`/api/playbooks/${playbook.id}`, { id: playbook.id, claimOwnership: true });
        addToast("success", t("playbooksPage.toast.claimed"));
        void refresh();
      } catch (err) {
        addToast("error", getErrorMessage(err, t("playbooksPage.error.claim")));
      } finally {
        setBusyAction((prev) => (prev === actionKey ? null : prev));
      }
    },
    [addToast, refresh, t],
  );

  const handleToggle = useCallback(
    async (playbook: SerializedPlaybook) => {
      const actionKey = `toggle:${playbook.id}`;
      setBusyAction(actionKey);
      try {
        await api.patch(`/api/playbooks/${playbook.id}`, { id: playbook.id, enabled: !playbook.enabled });
        addToast("success", t(playbook.enabled ? "playbooksPage.toast.disabled" : "playbooksPage.toast.enabled", { name: playbook.name }));
        void refresh();
      } catch (err) {
        addToast("error", getErrorMessage(err, t(playbook.enabled ? "playbooksPage.error.disable" : "playbooksPage.error.enable", { name: playbook.name })));
      } finally {
        setBusyAction((prev) => (prev === actionKey ? null : prev));
      }
    },
    [refresh, t, addToast],
  );

  const handleDelete = useCallback(
    async (playbook: SerializedPlaybook) => {
      setDeleteError(null);
      const actionKey = `delete:${playbook.id}`;
      setBusyAction(actionKey);
      try {
        await api.delete(`/api/playbooks/${playbook.id}`);
        setPendingDelete(null);
        addToast("success", t("playbooksPage.toast.deleted"));
        void refresh();
      } catch (err) {
        setDeleteError(getErrorMessage(err, t("playbooksPage.error.delete")));
      } finally {
        setBusyAction((prev) => (prev === actionKey ? null : prev));
      }
    },
    [refresh, setPendingDelete, t, addToast],
  );

  return { busyAction, startedRuns, deleteError, setDeleteError, handleTrigger, handleCancelRun, handleClaim, handleToggle, handleDelete };
}
