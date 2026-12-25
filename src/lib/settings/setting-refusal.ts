import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { settingLabel } from "./setting-label";

/** Refuses a setting in words: it is named as the settings page labels it. The key and the reason go along as details. */
export function settingRefusal(field: string, reason = "backend.settings.invalidValue", values?: Readonly<Record<string, string | number>>): ValidationError {
  return new ValidationError(t(reason, { ...values, field: settingLabel(field, t) }), { field, reason });
}
