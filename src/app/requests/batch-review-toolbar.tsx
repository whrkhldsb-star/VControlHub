"use client";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { useCommandReview } from "@/components/command/use-command-review";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { Disclosure } from "@/components/ui/disclosure";
import { maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-level";

type BatchRequest = {
  id: string;
  title: string;
  riskLevel: CommandRiskLevel | null;
  targets: (string | null)[];
};

type BatchReviewToolbarProps = {
  requests: BatchRequest[];
  children: ReactNode;
};

function BatchReviewSummary({ requests }: { requests: BatchRequest[] }) {
  const { t } = useI18n();
  const risks = requests.map(request => request.riskLevel);
  const riskLabel = (risk: CommandRiskLevel | null) => risk ? t(`requestsPage.risk.${risk}`) : t("requestsPage.batch.unrated");
  const highest = risks.some(Boolean) ? maxRiskLevel(...risks) : null;
  return (
    <div className="mt-3 space-y-2">
      <p className="font-medium text-[var(--text-primary)]">{t("requestsPage.batch.highestRisk", { risk: riskLabel(highest) })}</p>
      <ul className="max-h-[40dvh] space-y-2 overflow-y-auto">
        {requests.map(request => {
          const targets = request.targets.map((label, index) => (
            <li key={index}>{label ?? t("requestsPage.batch.targetUnavailable")}</li>
          ));
          return (
            <li key={request.id} data-inset className="space-y-1 break-words px-3 py-2 text-xs leading-5">
              <p className="font-medium text-[var(--text-primary)]">{request.title} · {t("requestsPage.card.risk", { risk: riskLabel(request.riskLevel) })}</p>
              {targets.length > 3 ? (
                <Disclosure variant="inset" title={t("requestsPage.card.targetCount", { count: targets.length })}>
                  <ul>{targets}</ul>
                </Disclosure>
              ) : targets.length ? <ul>{targets}</ul> : <p>{t("requestsPage.batch.targetUnavailable")}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Selection shared with the cards. The toolbar used to look for `data-id` on
 * its direct children, but the cards sit inside <PaginatedList>, so no row ever
 * got a checkbox and only "select all" worked. Cards render
 * <BatchSelectCheckbox id>, which draws nothing outside a toolbar.
 */
const BatchSelectionContext = createContext<{ selected: Set<string>; toggle: (id: string) => void; pendingIds: string[] } | null>(null);

export function BatchSelectCheckbox({ id }: { id: string }) {
  const { t } = useI18n();
  const selection = useContext(BatchSelectionContext);
  if (!selection || !selection.pendingIds.includes(id)) return null;
  return (
    <label
      className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded border border-[var(--border)] bg-[var(--modal-bg)] hover:bg-[var(--surface-elevated)]"
      aria-label={t("requestsPage.batch.selectOneAria")}
    >
      <input
        type="checkbox"
        className="h-3.5 w-3.5 accent-[var(--color-action)]"
        checked={selection.selected.has(id)}
        onChange={() => selection.toggle(id)}
      />
    </label>
  );
}

function useBatchSelection(pendingIds: string[]) {
  const { state, submit, isPending } = useCommandReview("batch");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [comment, setComment] = useState("");

  // Reset selection if the underlying pending list shrinks (e.g. after revalidate)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSelected((prev) => {
        const next = new Set<string>();
        for (const id of prev) if (pendingIds.includes(id)) next.add(id);
        return next.size === prev.size ? prev : next;
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [pendingIds]);

  const handled = useRef<typeof state | null>(null);

  // After each reviewed batch: on full success clear selection & comment; on partial failure
  // keep only the failed IDs selected so the reviewer can inspect or retry them without re-selecting.
  useEffect(() => {
    if (handled.current === state || (!state.success && !state.error)) return;
    const failedIds = Object.entries(state.results ?? {})
      .filter(([, outcome]) => outcome !== "ok")
      .map(([id]) => id);
    const timer = window.setTimeout(() => {
      handled.current = state;
      if (failedIds.length > 0) {
        setSelected(new Set(failedIds.filter((id) => pendingIds.includes(id))));
      } else if (state.success && !state.error) {
        setSelected(new Set());
        setComment("");
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [state, pendingIds]);

  return { state, submit, isPending, selected, setSelected, comment, setComment };
}

export function BatchReviewToolbar({ requests, children }: BatchReviewToolbarProps) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const pendingIds = useMemo(() => requests.map(request => request.id), [requests]);
  const { state, submit, isPending, selected, setSelected, comment, setComment } = useBatchSelection(pendingIds);
  const selectedRequests = requests.filter(request => selected.has(request.id));
  const [confirmation, setConfirmation] = useState<{
    decision: "approve" | "reject"; requests: BatchRequest[]; comment: string;
  } | null>(null);
  const pendingDecision = confirmation?.decision ?? null;
  const commentId = useId();
  const allSelected = pendingIds.length > 0 && pendingIds.every((id) => selected.has(id));
  const someSelected = selected.size > 0;

  const requestDecision = (decision: "approve" | "reject") => {
    setConfirmation({ decision, requests: selectedRequests, comment });
  };
  const stillCurrent = confirmation !== null && confirmation.comment === comment
    && confirmation.requests.length === selected.size
    && JSON.stringify(confirmation.requests) === JSON.stringify(selectedRequests);
  useEffect(() => {
    if (!confirmation || stillCurrent) return;
    const timer = window.setTimeout(() => {
      setConfirmation(null);
      addToast("warning", t("requestsPage.batch.selectionChanged"));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [confirmation, stillCurrent, addToast, t]);
  const submitDecision = () => {
    setConfirmation(null);
    if (!confirmation || !stillCurrent || isPending) return;
    const formData = new FormData();
    for (const { id } of confirmation.requests) formData.append("commandRequestId", id);
    formData.set("comment", confirmation.comment);
    formData.set("decision", confirmation.decision);
    void submit(formData);
  };

  // Why the requests that were not reviewed were refused: the action answers per request, and only the
  // count was shown ("1 approved, 1 failed").
  const refusals = useMemo(
    () => Array.from(new Set(Object.values(state.results ?? {}).filter((outcome) => outcome !== "ok"))),
    [state.results],
  );

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(pendingIds));
  }
  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const selectionContext = { selected, toggle: toggleOne, pendingIds };

  if (pendingIds.length === 0) {
    return <>{children}</>;
  }

  return (
    <div className="space-y-3" data-batch-review>
      <div data-tile className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
        <label className="inline-flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--color-action)]"
            checked={allSelected}
            onChange={toggleAll}
            aria-label={t("requestsPage.batch.selectAllAria")}
          />
          <span className="text-[var(--text-secondary)]">
            {t("requestsPage.batch.selectAll", { count: pendingIds.length })}
          </span>
        </label>
        {someSelected && (
          <span className="text-[var(--color-action-text)]">{t("requestsPage.batch.selectedCount", { count: selected.size })}</span>
        )}
        {state.success && (
          <span data-tone="success" className="text-[var(--success)]">
            {state.success}
          </span>
        )}
        {state.error && (
          <span data-tone="danger" className="text-[var(--danger)]">
            {state.error}
          </span>
        )}
        {refusals.length > 0 && (
          <ul className="basis-full space-y-0.5 text-xs text-[var(--danger)]" role="alert">
            {refusals.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        )}
      </div>

      <BatchSelectionContext.Provider value={selectionContext}>{children}</BatchSelectionContext.Provider>

      {someSelected && (
        <form
          onSubmit={(event) => event.preventDefault()}
          data-action-bar=""
          className="sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-20 flex-col items-stretch sm:flex-row sm:items-center lg:bottom-3"
          aria-label={t("requestsPage.batch.toolbarAria")}
        >
          <label htmlFor={commentId} className="sr-only">
            {t("requestsPage.batch.commentLabel")}
          </label>
          <input
            id={commentId}
            type="text"
            name="comment"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            // Enter in a text box submits the form with its first button, which is "approve": a comment typed
            // and confirmed with Enter approved every selected command.
            onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
            placeholder={t("requestsPage.batch.commentPlaceholder", { count: selected.size })}
            className={cn(UI_INPUT, "w-full min-w-0 sm:flex-1")}
          />
          <div className="grid w-full grid-cols-2 gap-2 sm:w-auto max-lg:[&>button]:min-h-11 max-sm:[&>button]:whitespace-normal">
            <ActionButton variant="success" disabled={isPending} onClick={() => requestDecision("approve")}>
              {isPending ? t("requestsPage.batch.pending") : t("requestsPage.batch.approve", { count: selected.size })}
            </ActionButton>
            <ActionButton variant="danger" disabled={isPending} onClick={() => requestDecision("reject")}>
              {isPending ? t("requestsPage.batch.pending") : t("requestsPage.batch.reject", { count: selected.size })}
            </ActionButton>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={stillCurrent}
        title={
          pendingDecision === "reject"
            ? t("requestsPage.batch.confirmRejectTitle", { count: selected.size })
            : t("requestsPage.batch.confirmApproveTitle", { count: selected.size })
        }
        description={<>
          {pendingDecision === "reject"
            ? t("requestsPage.batch.confirmRejectDesc", { count: selected.size })
            : t("requestsPage.batch.confirmApproveDesc", { count: selected.size })}
          {confirmation && <BatchReviewSummary requests={confirmation.requests} />}
        </>}
        cancelLabel={t("common.cancel")}
        confirmLabel={
          pendingDecision === "reject"
            ? t("requestsPage.batch.reject", { count: selected.size })
            : t("requestsPage.batch.approve", { count: selected.size })
        }
        confirmVariant={pendingDecision === "reject" ? "danger-solid" : "primary"}
        busy={isPending}
        onCancel={() => setConfirmation(null)}
        onConfirm={submitDecision}
      />
    </div>
  );
}
