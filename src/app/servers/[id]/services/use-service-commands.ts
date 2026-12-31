"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { severeRefusal } from "@/components/command/severe-command";
import { useIdempotencyKey } from "@/lib/hooks/use-idempotency-key";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import { SERVICE_ACTIONS, type ServiceAction, type ServiceActionFiled } from "@/lib/server-services/types";
import { isRecord } from "@/lib/type-guards";

/** Where a service's last command stands, as its row says it. */
export type ServiceCommandPhase = "filing" | "running" | "waiting" | "done" | "failed" | "rejected" | "cancelled" | "unknown" | "unfollowed";

export type TrackedServiceCommand = {
  action: ServiceAction;
  phase: ServiceCommandPhase;
  commandId?: string;
  /** The first line of why it failed. */
  reason?: string;
};

/** A change that would run at once and can cut the server off, or this site: asked about before it is filed. */
export type SevereServiceAction = { name: string; action: ServiceAction; riskReasons: string[]; platformNeeds?: true };

type CommandTarget = { status?: string; outcomeUnknown?: boolean; stderr?: string | null; stdout?: string | null };
type CommandDetail = { id: string; status: string; haltReason?: string | null; targets?: CommandTarget[] };

const OPEN: ReadonlySet<ServiceCommandPhase> = new Set(["running", "waiting"]);

/** Commands that were still open when the page was left: coming back finds their rows where they stand. */
const storageKey = (serverId: string) => `vch-service-commands:${serverId}`;

function readOpenCommands(serverId: string): Record<string, TrackedServiceCommand> {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(storageKey(serverId)) ?? "null");
    if (!isRecord(stored)) return {};
    return Object.fromEntries(Object.entries(stored).flatMap(([name, entry]): Array<[string, TrackedServiceCommand]> => {
      const action = isRecord(entry) ? SERVICE_ACTIONS.find((known) => known === entry.action) : undefined;
      return action && isRecord(entry) && typeof entry.commandId === "string"
        ? [[name, { action, commandId: entry.commandId, phase: entry.phase === "waiting" ? "waiting" : "running" }]] : [];
    }));
  } catch {
    return {};
  }
}

function keepOpenCommands(serverId: string, tracked: Record<string, TrackedServiceCommand>) {
  const open = Object.entries(tracked).filter(([, entry]) => entry.commandId && OPEN.has(entry.phase));
  try {
    if (open.length) sessionStorage.setItem(storageKey(serverId), JSON.stringify(Object.fromEntries(open)));
    else sessionStorage.removeItem(storageKey(serverId));
  } catch {
    // Without storage the page forgets them; the task center does not.
  }
}

const firstLine = (text: string | null | undefined) => (text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 240);

/** The phase a request's status means for the row; the reason of a failure is its target's first error line. */
export function phaseOf(command: CommandDetail): Pick<TrackedServiceCommand, "phase" | "reason"> {
  const target = command.targets?.[0];
  switch (command.status) {
    case "PENDING_APPROVAL":
      return { phase: "waiting" };
    case "COMPLETED":
      return { phase: "done" };
    case "REJECTED":
      return { phase: "rejected" };
    case "CANCELLED":
      return { phase: "cancelled" };
    case "FAILED":
      if (target?.outcomeUnknown || command.haltReason === "OUTCOME_UNKNOWN") return { phase: "unknown" };
      return { phase: "failed", reason: firstLine(target?.stderr) ?? firstLine(target?.stdout) };
    case "GONE":
      return { phase: "unknown" };
    default:
      return { phase: "running" };
  }
}

/**
 * Files a service's action and follows its request until it ends: every two seconds while one is open and the tab is
 * in view, never longer than the request lives. `onSettled` reads the list again once one has ended.
 */
export function useServiceCommands({ serverId, canFollow, onSettled }: { serverId: string; canFollow: boolean; onSettled: () => void }) {
  const { t } = useI18n();
  const { keyFor, settle } = useIdempotencyKey("service-ui:");
  const [tracked, setTracked] = useState<Record<string, TrackedServiceCommand>>(() => (canFollow && typeof window !== "undefined" ? readOpenCommands(serverId) : {}));
  useEffect(() => { keepOpenCommands(serverId, tracked); }, [serverId, tracked]);
  const [severe, setSevere] = useState<SevereServiceAction | null>(null);
  const open = useMemo(() => Object.entries(tracked).filter(([, entry]) => entry.commandId && OPEN.has(entry.phase)), [tracked]);
  const openKey = open.map(([name, entry]) => `${name}=${entry.commandId}`).join("\n");

  useResourcePolling({
    key: openKey,
    fetcher: (signal) => Promise.all(openKey.split("\n").filter(Boolean).map(async (pair) => {
      const [name, id] = [pair.slice(0, pair.lastIndexOf("=")), pair.slice(pair.lastIndexOf("=") + 1)];
      try {
        const { command } = await api.get<{ command: CommandDetail }>(`/api/commands/${encodeURIComponent(id)}`, { signal });
        return { name, command };
      } catch (error) {
        // Removed by the retention, or no longer this account's to read: nothing more will be said about it.
        if (error instanceof ApiError && error.status === 404) return { name, command: { id, status: "GONE" } };
        throw error;
      }
    })),
    intervalSeconds: 2, enabled: canFollow && open.length > 0, maxBackoffSeconds: 15,
    onSuccess: (answers) => {
      setTracked((current) => {
        const next = { ...current };
        for (const { name, command } of answers) {
          const entry = next[name];
          if (entry && entry.commandId === command.id) next[name] = { ...entry, ...phaseOf(command) };
        }
        return next;
      });
      // Decided from the answers: React runs the updater above later than this line.
      if (answers.some(({ command }) => !OPEN.has(phaseOf(command).phase))) onSettled();
    },
  });

  const run = useCallback(async (name: string, action: ServiceAction, acknowledgeRisk = false) => {
    setTracked((current) => ({ ...current, [name]: { action, phase: "filing" } }));
    const slot = JSON.stringify([serverId, name]);
    const idempotencyKey = keyFor(action, slot);
    try {
      const filed = await api.post<ServiceActionFiled>(`/api/servers/${encodeURIComponent(serverId)}/services`, {
        action, name, idempotencyKey, ...(acknowledgeRisk ? { acknowledgeRisk } : {}),
      });
      settle(slot, idempotencyKey);
      const phase = filed.status === "PENDING_APPROVAL" ? "waiting" : canFollow ? "running" : "unfollowed";
      setTracked((current) => ({ ...current, [name]: { action, phase, commandId: filed.commandId } }));
    } catch (error) {
      const asked = acknowledgeRisk ? null : severeRefusal(error);
      if (asked) {
        setTracked(({ [name]: _notFiled, ...rest }) => rest);
        setSevere({ name, action, riskReasons: asked.riskReasons });
        return;
      }
      setTracked((current) => ({ ...current, [name]: { action, phase: "failed", reason: getErrorMessage(error, t("serverServices.progress.failedNoReason")) } }));
    }
    setSevere(null);
  }, [canFollow, keyFor, serverId, settle, t]);

  /** The page knows by itself that this one takes the site down; the server need not refuse it first. */
  const ask = (name: string, action: ServiceAction) => setSevere({ name, action, riskReasons: [], platformNeeds: true });

  return { tracked, run, ask, severe, leave: () => setSevere(null) };
}
