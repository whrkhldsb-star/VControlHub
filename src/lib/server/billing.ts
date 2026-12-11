/** Rental expiry and monthly traffic allowance are part of the profile write. */
import { zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isTrafficQuotaMode, type TrafficQuotaMode } from "@/lib/public-status/billing";
import { GIB } from "./billing-form";

/** 1 PiB: far above any VPS allowance, low enough to stay exact in a double. */
const MAX_QUOTA_BYTES = 1024 ** 5;

export type ServerBillingInput = {
	/** `YYYY-MM-DD` in the application time zone, or empty to clear. */
	expiresOn?: string;
	/** Allowance in GiB, or empty for unlimited. */
	trafficQuotaGb?: string;
	trafficQuotaMode?: string;
};

export type ServerBillingValues = {
	expiresAt?: Date | null;
	trafficQuotaBytes?: bigint | null;
	trafficQuotaMode?: TrafficQuotaMode;
};

/** The billing inputs of a server form; null when the form has none (nothing to change). */
export function billingInputFromForm(formData: FormData): ServerBillingInput | null {
	const input: ServerBillingInput = {};
	for (const field of ["expiresOn", "trafficQuotaGb", "trafficQuotaMode"] as const) {
		const value = formData.get(field);
		if (value !== null) input[field] = String(value);
	}
	return Object.keys(input).length ? input : null;
}

/** Omit untouched columns entirely. Empty form controls explicitly clear their values. */
export function normalizeServerBilling(input: ServerBillingInput = {}): ServerBillingValues {
	const day = input.expiresOn?.trim();
	let expiresAt: Date | null = null;
	if (day) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ValidationError(t("backend.server.billing.expiryInvalid"));
		try {
			// The whole chosen day counts: the rental ends at its last second.
			expiresAt = zonedDateTimeToDate(`${day}T23:59:59`);
		} catch {
			throw new ValidationError(t("backend.server.billing.expiryInvalid"));
		}
	}
	const quotaText = input.trafficQuotaGb?.trim();
	let trafficQuotaBytes: bigint | null = null;
	if (quotaText) {
		const gib = Number(quotaText);
		if (!/^\d+(\.\d{1,3})?$/.test(quotaText) || !Number.isFinite(gib) || gib <= 0 || gib * GIB > MAX_QUOTA_BYTES) {
			throw new ValidationError(t("backend.server.billing.quotaInvalid"));
		}
		trafficQuotaBytes = BigInt(Math.round(gib * GIB));
	}
	return {
		...(day !== undefined && { expiresAt }),
		...(quotaText !== undefined && { trafficQuotaBytes }),
		...(input.trafficQuotaMode !== undefined && {
			trafficQuotaMode: isTrafficQuotaMode(input.trafficQuotaMode) ? input.trafficQuotaMode : "sum",
		}),
	};
}

export function billingAuditFields(input: ServerBillingInput | null) {
	const fields: (keyof ServerBillingValues)[] = [];
	if (input?.expiresOn !== undefined) fields.push("expiresAt");
	if (input?.trafficQuotaGb !== undefined) fields.push("trafficQuotaBytes");
	if (input?.trafficQuotaMode !== undefined) fields.push("trafficQuotaMode");
	return fields;
}
