import type { Prisma } from "@prisma/client";
import type { CostCurrency } from "../types";
import type {
  BillingRowIssue,
  CloudBillingAccountConfig,
  CloudBillingAccountRecord,
  CloudBillingProvider,
  CloudBillingSyncRunRecord,
  CloudBillingSyncStatus,
} from "./types";

export const DEFAULT_CURRENCY: CostCurrency = "USD";

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export function parseConfig(raw: Prisma.JsonValue | null | undefined): CloudBillingAccountConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as CloudBillingAccountConfig;
}

// Older accounts contain free-form errors. Only validated fields from a new
// diagnostic can contribute to a reader's summary.
function accountDiagnostic(raw: string | null) {
  if (raw?.startsWith("billing:v1:")) {
    try {
      const { detail, issues } = JSON.parse(raw.slice("billing:v1:".length));
      if (typeof detail === "string" && Array.isArray(issues)) {
        const safe: BillingRowIssue[] = [];
        for (const issue of issues.slice(0, 20)) {
          if (Number.isSafeInteger(issue?.row) && issue.row > 0 && (issue.reason === "date" || issue.reason === "amount")) {
            safe.push({ row: issue.row, reason: issue.reason });
          }
        }
        return { lastSyncError: detail, lastSyncIssues: safe };
      }
    } catch { /* Legacy, unstructured detail. */ }
  }
  return { lastSyncError: raw };
}

export function toAccountRecord(row: {
  id: string;
  name: string;
  provider: string;
  config: Prisma.JsonValue;
  currency: string;
  enabled: boolean;
  teamId: string | null;
  lastSyncAt: Date | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  lastSyncImported: number;
  lastSyncSkipped: number;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}): CloudBillingAccountRecord {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider as CloudBillingProvider,
    currency: (row.currency as CostCurrency) || DEFAULT_CURRENCY,
    enabled: row.enabled,
    config: parseConfig(row.config),
    teamId: row.teamId ?? null,
    lastSyncAt: iso(row.lastSyncAt),
    lastSyncStatus: (row.lastSyncStatus as CloudBillingSyncStatus | null) ?? null,
    ...accountDiagnostic(row.lastSyncError),
    lastSyncImported: row.lastSyncImported,
    lastSyncSkipped: row.lastSyncSkipped,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toRunRecord(row: {
  id: string;
  accountId: string;
  month: string;
  status: string;
  imported: number;
  skipped: number;
  errorMessage: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}): CloudBillingSyncRunRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    month: row.month,
    status: row.status as CloudBillingSyncStatus,
    imported: row.imported,
    skipped: row.skipped,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
  };
}
