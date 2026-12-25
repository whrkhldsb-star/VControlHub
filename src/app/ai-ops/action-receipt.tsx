import Link from "next/link";
import { AI_OPS_ACTION_LEASE_MS, type AiOpsLogRecord } from "@/lib/ai/ops/types";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { operationTaskHref } from "@/lib/ui/deep-links";
import { StatusBadge } from "@/components/status-badge";

type ScanAction = AiOpsLogRecord["actions"][number];

export function hasReceipt(action: ScanAction) {
  // An interrupted submission keeps its lease. Once that has lapsed the server accepts a new claim.
  const lapsed = action.result === "in_progress" && Boolean(action.leaseId)
    && Date.now() - Date.parse(action.executedAt ?? "") >= AI_OPS_ACTION_LEASE_MS;
  return !lapsed && Boolean(action.executed || action.executedAt || action.leaseId || action.result === "needs_manual_review");
}

function receiptStatus(action: ScanAction) {
  if (action.result === "needs_manual_review") return "review";
  if (action.result === "in_progress") return "pending";
  if (!action.executed) return "failed";
  if (action.jobStatus === "FAILED" || action.jobStatus === "CANCELLED") return "failed";
  if (action.jobStatus === "RUNNING") return "running";
  if (action.jobStatus === "PENDING") return "queued";
  if (action.action === "alert.evaluate" && !action.jobStatus) return "unavailable";
  return "completed";
}

function withheldReason(result?: string) {
  if (result?.includes("analysis is unavailable")) return "aiOpsPage.receipt.withheldProvider";
  if (result?.includes("lost its job lease")) return "aiOpsPage.receipt.withheldLease";
  if (result?.startsWith("Withheld")) return "aiOpsPage.receipt.withheldSettings";
  return "aiOpsPage.receipt.notSubmitted";
}

export function ActionReceipt({ action, automatic }: { action: ScanAction; automatic?: boolean }) {
  const { t, locale } = useI18n();
  const submitted = hasReceipt(action);
  const status = receiptStatus(action);
  const pruned = action.result?.match(/^Pruned (\d+) stale completed jobs$/)?.[1];
  const approval = "approved" in action && action.approved ? action : null;
  if (automatic && !submitted) {
    return <p className="mt-2 text-xs text-[var(--text-secondary)]">{action.errorMessage || t(withheldReason(action.result))}</p>;
  }
  if (!submitted && !approval) return null;
  return (
    <div className="mt-2 space-y-1 text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]">
      {approval && <p>{t("aiOpsPage.receipt.approval", {
        name: approval.approvedByName || approval.approvedBy || "—",
        time: approval.approvedAt ? formatDateTime(approval.approvedAt, locale) : "—",
      })}</p>}
      {submitted && (
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={status === "failed" ? "danger" : status === "completed" ? "success" : "info"} size="sm">
            {t(`aiOpsPage.receipt.${status}`)}
          </StatusBadge>
          {action.executedAt && <time dateTime={action.executedAt}>{formatDateTime(action.executedAt, locale)}</time>}
          {action.jobId && action.jobStatus && (
            <Link className="text-[var(--accent)] underline" href={operationTaskHref(`job:${action.jobId}`)}>
              {t("aiOpsPage.receipt.job")}
            </Link>
          )}
        </div>
      )}
      {action.errorMessage && <p>{action.errorMessage}</p>}
      {action.action === "cache.purge:stale" && action.executed && pruned && <p>{t("aiOpsPage.action.removed", { count: pruned })}</p>}
    </div>
  );
}
