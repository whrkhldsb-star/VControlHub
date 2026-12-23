import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { settingLabel } from "./setting-label";

/** Refuses a setting in words: it is named as the settings page labels it. The key and the reason go along as details. */
export function settingRefusal(field: string, reason = "backend.settings.invalidValue", limits?: { min: number; max: number }): ValidationError {
	const values = { field: settingLabel(field, t), ...(limits ? { min: limits.min, max: limits.max } : {}) };
	return new ValidationError(t(reason, values), { field, reason });
}
