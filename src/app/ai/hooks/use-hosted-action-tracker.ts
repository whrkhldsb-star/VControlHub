"use client";

/**
 * `useHostedActionTracker` — follows the hosted actions of the open conversation that are running or waiting
 * for a reviewer, by polling GET /api/ai/hosted-actions/[id] (which also settles an action whose command
 * already finished), and cancels their command through PATCH /api/commands.
 *
 * Actions come from two places:
 *   - registered by the page: a confirmation that runs inline, a review receipt, an Auto / Full auto step of a
 *     stream (`track`);
 *   - restored from the transcript: an action it shows as EXECUTING, or APPROVED with a command request.
 *
 * Polling is bounded: one loop for the open conversation, a 1.5 s interval that slows down for long runs,
 * failures and hidden tabs, and it stops when nothing is open, on a conversation switch and on unmount. An action
 * the transcript settled before a poll saw it end is read once more, for its final targets.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { api } from "@/lib/http/api-client";
import { isAbortError } from "@/lib/errors/adapters";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ToastFn } from "@/components/toast-provider";

import { isTerminalActionStatus, rollbackSourceOf } from "../ai-hosted-action-utils";
import type { HostedActionLive, HostedActionStatus, Message } from "../ai-types";

/** Where a followed action is: running now, waiting for another approver, or final. */
export type TrackedPhase = "running" | "review" | "settled";

/** A one-click config rollback request: proposed (a new card to confirm), never run from here. */
export type RollbackState = "idle" | "pending" | "requested" | "failed";

export type TrackedAction = {
  actionId: string;
  conversationId: string;
  phase: TrackedPhase;
  status: HostedActionStatus | null;
  commandRequestId: string | null;
  /** When it settles the assistant continues by itself (an inline confirmation, a timed-out Auto step). */
  autoContinue: boolean;
  /** The latest poll answer: live target status and masked output. */
  live: HostedActionLive | null;
  /** The last poll failed; the loop retries with a longer interval. */
  pollFailed: boolean;
  cancel: "idle" | "pending" | "requested" | "failed";
};

export type TrackInput = {
  actionId: string;
  conversationId: string;
  mode: "run" | "review";
  commandRequestId?: string | null;
  autoContinue?: boolean;
};

type Registration = {
  conversationId: string;
  mode: "run" | "review";
  commandRequestId: string | null;
  autoContinue: boolean;
};

type LiveEntry = { live: HostedActionLive | null; failures: number; gone: boolean };

export const RUN_POLL_INTERVAL_MS = 1_500;
const REVIEW_POLL_INTERVAL_MS = 15_000;
const HIDDEN_POLL_INTERVAL_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const TICK_MS = 500;
/** Polled per tick at most; the rest wait their turn (the read limit is 120 a minute). */
const MAX_POLLS_PER_TICK = 3;

const RUNNING_COMMAND_STATUSES = new Set(["APPROVED", "RUNNING", "CANCELLING"]);

function phaseOf(status: HostedActionStatus | null, live: HostedActionLive | null, mode: "run" | "review"): TrackedPhase {
  if (isTerminalActionStatus(status)) return "settled";
  if (live?.command?.status === "PENDING_APPROVAL") return "review";
  if (status === "EXECUTING") return "running";
  if (status === "APPROVED") {
    // Filed for review; once a reviewer approved it, the command runs while the card still says APPROVED.
    return live?.command && RUNNING_COMMAND_STATUSES.has(live.command.status) ? "running" : "review";
  }
  return mode === "review" ? "review" : "running";
}

/** How long to wait before polling an action again. */
export function pollIntervalFor(input: { phase: TrackedPhase; failures: number; elapsedMs: number; hidden: boolean }): number {
  let interval = input.phase === "review"
    ? REVIEW_POLL_INTERVAL_MS
    : input.elapsedMs > 60 * 60_000
      ? MAX_BACKOFF_MS
      : input.elapsedMs > 10 * 60_000
        ? 5_000
        : input.elapsedMs > 2 * 60_000
          ? 3_000
          : RUN_POLL_INTERVAL_MS;
  if (input.failures > 0) interval = Math.min(MAX_BACKOFF_MS, interval * 2 ** Math.min(input.failures, 5));
  if (input.hidden) interval = Math.max(interval, HIDDEN_POLL_INTERVAL_MS);
  return interval;
}

function useTrackedActions(
  messages: Message[],
  activeConvId: string | null,
  registrations: Record<string, Registration>,
  liveById: Record<string, LiveEntry>,
  cancelById: Record<string, TrackedAction["cancel"]>,
) {
  // What the transcript says about the open conversation's actions.
  const transcript = useMemo(() => {
    const byId = new Map<string, { status: HostedActionStatus; commandRequestId: string | null }>();
    const rollbackStatusesBySource = new Map<string, HostedActionStatus[]>();
    for (const message of messages) {
      if (activeConvId && message.conversationId && message.conversationId !== activeConvId) continue;
      for (const action of message.hostedActions ?? []) {
        byId.set(action.id, { status: action.status, commandRequestId: action.commandRequestId ?? null });
        const sourceId = rollbackSourceOf(action);
        if (sourceId) {
          const list = rollbackStatusesBySource.get(sourceId) ?? [];
          list.push(action.status);
          rollbackStatusesBySource.set(sourceId, list);
        }
      }
    }
    return { byId, rollbackStatusesBySource };
  }, [messages, activeConvId]);

  const tracked = useMemo(() => {
    const out: Record<string, TrackedAction> = {};
    if (!activeConvId) return out;
    const ids = new Set<string>();
    for (const [id, entry] of transcript.byId) {
      if (entry.status === "EXECUTING" || (entry.status === "APPROVED" && entry.commandRequestId)) ids.add(id);
    }
    for (const [id, registration] of Object.entries(registrations)) {
      if (registration.conversationId === activeConvId) ids.add(id);
    }
    for (const id of ids) {
      const registration = registrations[id];
      const fromTranscript = transcript.byId.get(id) ?? null;
      const entry = liveById[id];
      const live = entry?.live ?? null;
      // A final transcript wins over an older poll; otherwise the poll is the newer word.
      const status: HostedActionStatus | null = isTerminalActionStatus(fromTranscript?.status)
        ? fromTranscript!.status
        : live?.action.status ?? fromTranscript?.status ?? null;
      const mode = registration?.mode ?? (fromTranscript?.status === "APPROVED" ? "review" : "run");
      out[id] = {
        actionId: id,
        conversationId: activeConvId,
        phase: entry?.gone ? "settled" : phaseOf(status, live, mode),
        status,
        commandRequestId: registration?.commandRequestId
          ?? fromTranscript?.commandRequestId
          ?? live?.action.commandRequestId
          ?? live?.command?.id
          ?? null,
        autoContinue: registration?.autoContinue ?? false,
        live,
        pollFailed: (entry?.failures ?? 0) > 0,
        cancel: cancelById[id] ?? "idle",
      };
    }
    return out;
  }, [activeConvId, cancelById, liveById, registrations, transcript]);

  // The transcript can settle a followed card before a poll saw it end: a stream's last step is answered at once,
  // and the page then reads the transcript. The card would keep that poll's targets (approved, no exit code), so
  // it is read once more.
  const rereadIds = useMemo(() => new Set(Object.values(tracked)
    .filter((action) => action.phase === "settled" && action.live !== null && !isTerminalActionStatus(action.live.action.status)
      && !liveById[action.actionId]?.gone)
    .map((action) => action.actionId)), [tracked, liveById]);

  return { tracked, rereadIds, transcript };
}

export function useHostedActionTracker({
  activeConvId,
  messages,
  addToast,
  onSettled,
  onRollbackRequested,
}: {
  activeConvId: string | null;
  messages: Message[];
  addToast: ToastFn;
  /** Once per action that a poll found final. */
  onSettled?: (action: TrackedAction) => void;
  /** A rollback card was proposed (or an open one found): the transcript should be read again to show it. */
  onRollbackRequested?: (input: { sourceActionId: string; rollbackActionId: string | null }) => void;
}) {
  const { t } = useI18n();
  const [registrations, setRegistrations] = useState<Record<string, Registration>>({});
  const [liveById, setLiveById] = useState<Record<string, LiveEntry>>({});
  const [cancelById, setCancelById] = useState<Record<string, TrackedAction["cancel"]>>({});
  const [rawRollbackById, setRollbackById] = useState<Record<string, RollbackState>>({});
  const [rollbackActionBySource, setRollbackActionBySource] = useState<Record<string, string>>({});

  const { tracked, rereadIds, transcript } = useTrackedActions(
    messages, activeConvId, registrations, liveById, cancelById,
  );

  const trackedRef = useRef(tracked);
  const onSettledRef = useRef(onSettled);
  const settledRef = useRef(new Set<string>());
  const schedule = useRef(new Map<string, { started: number; last: number; failures: number }>());
  useEffect(() => {
    trackedRef.current = tracked;
    onSettledRef.current = onSettled;
  }, [tracked, onSettled]);

  const track = useCallback((input: TrackInput) => {
    setRegistrations((prev) => {
      const existing = prev[input.actionId];
      return {
        ...prev,
        [input.actionId]: {
          conversationId: input.conversationId,
          mode: input.mode,
          commandRequestId: input.commandRequestId ?? existing?.commandRequestId ?? null,
          autoContinue: Boolean(input.autoContinue) || Boolean(existing?.autoContinue),
        },
      };
    });
    // Nothing else to do: an action never polled is due on the loop's next pass (at most TICK_MS away).
  }, []);

  const hasOpen = rereadIds.size > 0 || Object.values(tracked).some((action) => action.phase !== "settled");

  const pollingKey = hasOpen ? activeConvId : null;
  useEffect(() => {
    schedule.current = new Map();
  }, [pollingKey]);

  const { refresh } = useResourcePolling({
    key: pollingKey,
    intervalSeconds: TICK_MS / 1000,
    // Waiting for approval and running in a hidden tab each have their own slower cadence.
    pauseWhenHidden: false,
    fetcher: async (signal) => {
      const now = Date.now();
      const hidden = document.visibilityState === "hidden";
      let polled = 0;
      for (const action of Object.values(tracked)) {
        if (signal.aborted || polled >= MAX_POLLS_PER_TICK) break;
        if (action.phase === "settled" && !rereadIds.has(action.actionId)) continue;
        const timing = schedule.current.get(action.actionId) ?? { started: now, last: 0, failures: 0 };
        const interval = pollIntervalFor({
          phase: action.phase, failures: timing.failures, elapsedMs: now - timing.started, hidden,
        });
        if (now - timing.last < interval) continue;
        timing.last = Date.now();
        schedule.current.set(action.actionId, timing);
        polled++;
        try {
          const live = await api.get<HostedActionLive>(`/api/ai/hosted-actions/${action.actionId}`, { signal });
          if (signal.aborted || !live?.action) continue;
          timing.failures = 0;
          setLiveById((prev) => ({ ...prev, [action.actionId]: { live, failures: 0, gone: false } }));
          if (isTerminalActionStatus(live.action.status) && !settledRef.current.has(action.actionId)) {
            settledRef.current.add(action.actionId);
            // A card the transcript already shows final needs no second read of the transcript.
            if (action.phase !== "settled") onSettledRef.current?.({ ...action, status: live.action.status, live, phase: "settled" });
          }
        } catch (error) {
          if (signal.aborted || isAbortError(error)) continue;
          // Gone, or not this account's: stop following it.
          const gone = error instanceof ApiError && (error.status === 404 || error.status === 403);
          const count = ++timing.failures;
          setLiveById((prev) => ({
            ...prev,
            [action.actionId]: { live: prev[action.actionId]?.live ?? null, failures: count, gone },
          }));
        }
      }
    },
  });

  /** Stop the command behind an action (or withdraw it while it waits for review). */
  const cancel = useCallback(async (actionId: string) => {
    const action = trackedRef.current[actionId];
    const commandRequestId = action?.commandRequestId;
    if (!commandRequestId || action.phase === "settled") return;
    setCancelById((prev) => ({ ...prev, [actionId]: "pending" }));
    try {
      await api.patch("/api/commands", { action: "cancel", commandRequestId, reason: t("aiPage.live.cancelReason") });
      setCancelById((prev) => ({ ...prev, [actionId]: "requested" }));
      if (trackedRef.current[actionId]?.commandRequestId === commandRequestId) {
        for (const timing of schedule.current.values()) timing.last = 0;
        void refresh();
      }
    } catch (error) {
      setCancelById((prev) => ({ ...prev, [actionId]: "failed" }));
      addToast("error", getErrorMessage(error, t("aiPage.live.cancelFailed")));
    }
  }, [addToast, t, refresh]);

  const onRollbackRequestedRef = useRef(onRollbackRequested);
  useEffect(() => {
    onRollbackRequestedRef.current = onRollbackRequested;
  }, [onRollbackRequested]);

  /**
   * Propose restoring the backup of a completed config change (POST …/rollback-config). The server creates a
   * rollback card that waits for the requester's confirmation; nothing is restored by this request.
   */
  const rollback = useCallback(async (sourceActionId: string, options?: { force?: boolean }) => {
    setRollbackById((prev) => ({ ...prev, [sourceActionId]: "pending" }));
    try {
      const response = await api.post<{ action?: { id?: string } | null; created?: boolean }>(
        `/api/ai/hosted-actions/${sourceActionId}/rollback-config`,
        options?.force ? { force: true } : {},
      );
      const rollbackActionId = typeof response?.action?.id === "string" ? response.action.id : null;
      if (rollbackActionId) {
        setRollbackActionBySource((prev) => ({ ...prev, [sourceActionId]: rollbackActionId }));
      }
      setRollbackById((prev) => ({ ...prev, [sourceActionId]: "requested" }));
      addToast("success", t(response?.created === false ? "aiPage.rollback.alreadyOpen" : "aiPage.rollback.requested"));
      onRollbackRequestedRef.current?.({
        sourceActionId,
        rollbackActionId,
      });
    } catch (error) {
      setRollbackById((prev) => ({ ...prev, [sourceActionId]: "failed" }));
      addToast("error", getErrorMessage(error, t("aiPage.rollback.failed")));
    }
  }, [addToast, t]);

  // Release the per-source rollback lock once the created rollback action reaches a
  // retryable terminal status (FAILED / REJECTED / CANCELLED) with no open rollback card.
  const rollbackById = useMemo(() => {
    const out: Record<string, RollbackState> = { ...rawRollbackById };
    const RETRYABLE_ROLLBACK_STATUSES = new Set<string>(["FAILED", "REJECTED", "CANCELLED"]);
    const OPEN_ROLLBACK_STATUSES = new Set<string>(["PENDING_APPROVAL", "APPROVED", "EXECUTING"]);
    for (const [sourceId, state] of Object.entries(out)) {
      if (state !== "requested") continue;
      const linkedRollbackId = rollbackActionBySource[sourceId];
      const linkedStatus = linkedRollbackId
        ? (liveById[linkedRollbackId]?.live?.action.status ?? transcript.byId.get(linkedRollbackId)?.status ?? null)
        : null;
      const statuses = transcript.rollbackStatusesBySource.get(sourceId) ?? [];
      const hasOpen = statuses.some((s) => OPEN_ROLLBACK_STATUSES.has(s)) ||
        (linkedStatus !== null && OPEN_ROLLBACK_STATUSES.has(linkedStatus));
      if (hasOpen) continue;
      if (
        (linkedStatus && RETRYABLE_ROLLBACK_STATUSES.has(linkedStatus)) ||
        (statuses.length > 0 && statuses.every((s) => RETRYABLE_ROLLBACK_STATUSES.has(s)))
      ) {
        out[sourceId] = "idle";
      }
    }
    return out;
  }, [liveById, rawRollbackById, rollbackActionBySource, transcript]);

  return { tracked, track, cancel, rollback, rollbackById };
}
