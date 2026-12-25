import { openSettingSecret } from "./secrets";
import type { TurnstileConfig } from "./turnstile-client";
import {
  TURNSTILE_SECRET_KEY_SETTING, TURNSTILE_SITE_KEY_SETTING,
  turnstileConfigRejected, turnstileSecretForWrite,
} from "./turnstile-preflight";
import { ConflictError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

export const TURNSTILE_KEYS = [TURNSTILE_SITE_KEY_SETTING, TURNSTILE_SECRET_KEY_SETTING];

/**
 * Login trims both halves. A staged secret also needs a verdict, even without a site key. `current` holds stored
 * rows: a stored secret the write keeps is opened, and one that does not open is refused before Cloudflare sees it.
 */
export function effectiveTurnstilePair(current: ReadonlyMap<string, string>, writes: ReadonlyMap<string, string>): TurnstileConfig | null {
  const secretKey = turnstileSecretForWrite(writes, () => openSettingSecret(TURNSTILE_SECRET_KEY_SETTING, current.get(TURNSTILE_SECRET_KEY_SETTING) ?? ""));
  if (!secretKey) return null;
  const siteKey = writes.get(TURNSTILE_SITE_KEY_SETTING) ?? current.get(TURNSTILE_SITE_KEY_SETTING) ?? "";
  return { siteKey: siteKey.trim(), secretKey };
}

export async function checkTurnstilePair(pair: TurnstileConfig | null) {
  const rejected = pair !== null && await turnstileConfigRejected(pair);
  return { pair, rejected };
}

type Verdict = Awaited<ReturnType<typeof checkTurnstilePair>>;

export function assertTurnstileAccepted(verdict: Verdict) {
  if (verdict.rejected) {
    throw new ValidationError(t("backend.settings.turnstileSecretRejected"), {
      field: TURNSTILE_SECRET_KEY_SETTING, reason: "backend.settings.turnstileSecretRejected",
    });
  }
  return verdict.pair;
}

export type VerifyTurnstilePair = (current: TurnstileConfig | null) => void;

class TurnstilePairChanged extends ConflictError {
  constructor() {
    super(t("backend.concurrency.lockBusy"));
  }
}

/**
 * The transaction can only compare pairs. Keep the replacement in this call's
 * closure, out of errors and logs. By the time the retry runs, the transaction
 * has rolled back and the import has released its session advisory lock.
 */
export async function withTurnstileRecheck<T>(
  verdict: Verdict,
  write: (verify: VerifyTurnstilePair) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let replacement: TurnstileConfig | null = null;
    try {
      return await write((current) => {
        if (current?.siteKey !== verdict.pair?.siteKey || current?.secretKey !== verdict.pair?.secretKey) {
          replacement = current;
          throw new TurnstilePairChanged();
        }
        assertTurnstileAccepted(verdict);
      });
    } catch (error) {
      if (!(error instanceof TurnstilePairChanged) || attempt >= 3) throw error;
    }
    // Only the repeatable secret check is retried. Widget tokens belong to the API request.
    verdict = await checkTurnstilePair(replacement);
    assertTurnstileAccepted(verdict);
  }
}
