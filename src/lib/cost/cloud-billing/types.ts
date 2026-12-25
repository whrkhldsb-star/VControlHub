/** An account whose bills are imported from a CSV export. */
import type { CostCategory, CostCurrency } from "../types";

export const CLOUD_BILLING_PROVIDER_VALUES = [
  "aws",
  "aliyun",
  "tencent",
  "generic_csv",
] as const;
export type CloudBillingProvider = (typeof CLOUD_BILLING_PROVIDER_VALUES)[number];

export const CLOUD_BILLING_SYNC_STATUS_VALUES = [
  "running",
  "ok",
  "error",
  "partial",
] as const;
export type CloudBillingSyncStatus = (typeof CLOUD_BILLING_SYNC_STATUS_VALUES)[number];

/** Plain config hints (no secrets). */
export type CloudBillingAccountConfig = {
  /** For display. */
  region?: string;
  /** Optional account / payer id for display */
  accountId?: string;
  /** The bill itself, pasted in. */
  sampleCsv?: string;
  /** Address of a CSV export (date,amount,...). */
  billingCsvUrl?: string;
  /** Map product family → CostCategory override */
  categoryMap?: Record<string, CostCategory>;
};

export type BillingRowIssue = { row: number; reason: "date" | "amount" };

export interface CloudBillingAccountRecord {
  id: string;
  name: string;
  provider: CloudBillingProvider;
  currency: CostCurrency;
  enabled: boolean;
  config: CloudBillingAccountConfig;
  teamId: string | null;
  lastSyncAt: string | null;
  lastSyncStatus: CloudBillingSyncStatus | null;
  lastSyncError: string | null;
  lastSyncIssues?: BillingRowIssue[];
  lastSyncImported: number;
  lastSyncSkipped: number;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CloudBillingSyncRunRecord {
  id: string;
  accountId: string;
  month: string;
  status: CloudBillingSyncStatus;
  imported: number;
  skipped: number;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface CloudBillingLineItem {
  /** Stable id for upsert (provider-specific charge id or hash) */
  externalId: string;
  fractionalCent?: boolean;
  category: CostCategory;
  /** Display provider label (e.g. "AWS · EC2") */
  providerLabel: string;
  amount: string;
  currency: CostCurrency;
  effectiveDate: string; // YYYY-MM-DD
  notes?: string;
  productCode?: string;
  tags?: string[];
}

export interface CloudBillingFetchResult {
  items: CloudBillingLineItem[];
  warnings: string[];
  /** Source rows that could not be read (CSV); counted as skipped. */
  rejectedRows?: number;
  rowIssues?: BillingRowIssue[];
}
