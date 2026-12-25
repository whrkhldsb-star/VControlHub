import { decrypt, type StoredSecretProblem } from "@/lib/crypto/service";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { settingLabel } from "./setting-label";

/**
 * A stored secret setting that does not open with this installation's ENCRYPTION_KEY: plain text, another key's
 * envelope or a damaged row. It names the setting, never the value, and is raised where the secret would have been
 * used, so the delivery result, the test button or the backup run says which setting to enter again instead of the
 * far end refusing a wrong credential.
 */
export class SettingSecretError extends BusinessError {
  readonly key: string;
  readonly problem: StoredSecretProblem;

  constructor(key: string, problem: StoredSecretProblem) {
    super(t("backend.settings.storedSecretUnreadable", { field: settingLabel(key, t) }));
    this.name = "SettingSecretError";
    this.key = key;
    this.problem = problem;
  }
}

/** The plain text of the secret setting `key` as stored: empty when unset, else the envelope toStoredValue sealed. */
export function openSettingSecret(key: string, stored: string): string {
  return stored === "" ? "" : decrypt(stored, (problem) => new SettingSecretError(key, problem));
}

/**
 * Whether `typed` hands the stored secret back: its sealed text, or the plain text it opens to. A stored value that
 * does not open has no plain text anyone could repeat, so any other typed value replaces it.
 */
export function repeatsStoredSecret(key: string, stored: string, typed: string): boolean {
  if (typed === stored) return true;
  try {
    return openSettingSecret(key, stored) === typed;
  } catch (error) {
    if (error instanceof SettingSecretError) return false;
    throw error;
  }
}
