/**
 * Zod schemas for cloud billing accounts + sync.
 */
import { z } from "zod";

import { normalizePublicHttpUrl } from "@/lib/storage/direct-access-url";

import { costCurrencySchema, costMonthSchema } from "../schema";
import { CLOUD_BILLING_PROVIDER_VALUES } from "./types";

export const cloudBillingProviderSchema = z.enum(CLOUD_BILLING_PROVIDER_VALUES);

const cloudBillingConfigObjectSchema = z
  .object({
    region: z.string().trim().max(64).optional(),
    accountId: z.string().trim().max(128).optional(),
    sampleCsv: z.string().max(200_000).optional(),
    /** HTTPS/HTTP CSV export URL (CUR dump, custom bill export). Validated against public-host SSRF rules. */
    billingCsvUrl: z.string().trim().max(2048).optional(),
    categoryMap: z.record(z.string(), z.enum(["vps", "bandwidth", "storage", "other"])).optional(),
  })
  .strict();

export type CloudBillingConfigParsed = {
  region?: string;
  accountId?: string;
  sampleCsv?: string;
  billingCsvUrl?: string;
  categoryMap?: Record<string, "vps" | "bandwidth" | "storage" | "other">;
};

export const cloudBillingConfigSchema = cloudBillingConfigObjectSchema.transform(
  (cfg, ctx): CloudBillingConfigParsed => {
    const raw = cfg.billingCsvUrl?.trim();
    // Report the SSRF/credential rejection as a zod issue rather than throwing
    // out of the transform: a throw escapes `safeParse` itself, so every caller
    // would have to wrap validation in try/catch to get a 400 instead of a 500.
    let billingCsvUrl: string | undefined;
    if (raw) {
      try {
        billingCsvUrl = normalizePublicHttpUrl(raw);
      } catch {
        ctx.addIssue({
          code: "invalid_format",
          format: "public HTTP(S) URL without credentials",
          path: ["billingCsvUrl"],
        });
      }
    }
    return {
      region: cfg.region,
      accountId: cfg.accountId,
      sampleCsv: cfg.sampleCsv,
      billingCsvUrl,
      categoryMap: cfg.categoryMap,
    };
  },
);

function validateCsvSource(val: { provider: string; enabled?: boolean; config: CloudBillingConfigParsed }, ctx: z.RefinementCtx) {
  if (val.provider !== "generic_csv" && val.enabled === false) return;
  if (val.config.sampleCsv?.trim() || val.config.billingCsvUrl?.trim()) return;
  for (const field of ["sampleCsv", "billingCsvUrl"]) {
    ctx.addIssue({ code: "custom", path: ["config", field], message: "At least one field must be provided" });
  }
}

export const billingSourceSchema = z.object({ provider: cloudBillingProviderSchema, config: cloudBillingConfigSchema }).superRefine(validateCsvSource);

/** Sent and dropped: the customer comes from the session, and no import has ever needed a provider's credentials. */
const IGNORED = { teamId: z.unknown().optional(), credentials: z.unknown().optional() };

export const createCloudBillingAccountSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    provider: cloudBillingProviderSchema,
    currency: costCurrencySchema.optional(),
    enabled: z.boolean().optional(),
    config: cloudBillingConfigSchema.optional(),
    ...IGNORED,
  })
  .strict()
  .transform(({ teamId: _teamId, credentials: _credentials, ...rest }) => ({
    ...rest,
    config: rest.config ?? ({} as CloudBillingConfigParsed),
  }))
  .superRefine(validateCsvSource);

export const updateCloudBillingAccountSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    currency: costCurrencySchema.optional(),
    enabled: z.boolean().optional(),
    config: cloudBillingConfigSchema.optional(),
    ...IGNORED,
  })
  .strict()
  .transform(({ teamId: _teamId, credentials: _credentials, ...rest }) => rest)
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field must be provided" });

export const syncCloudBillingSchema = z.object({
  month: costMonthSchema.optional(),
});

