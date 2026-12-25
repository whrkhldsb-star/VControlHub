"use client";

import { TwoFactorSettings } from "@/components/two-factor-settings";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * The account's two-factor card, with what turning it on or off costs beyond
 * the second factor itself: every API token the account created is revoked
 * together with its other sessions. The number is the one the server will
 * revoke, shown before the code is entered instead of being found out when an
 * integration stops working.
 */
export function AccountTwoFactorSettings({
  enabled,
  recoveryGraceUntil,
  activeApiTokens,
}: {
  enabled: boolean;
  recoveryGraceUntil?: number;
  /** API tokens of this account that work right now. */
  activeApiTokens: number;
}) {
  const { t } = useI18n();
  return (
    <>
      <TwoFactorSettings enabled={enabled} recoveryGraceUntil={recoveryGraceUntil} />
      {activeApiTokens > 0 ? (
        <Notice tone="warning" compact className="mt-3" data-testid="two-factor-api-token-impact">
          {t(enabled ? "accountSecurity.twoFactorDisableRevokesTokens" : "accountSecurity.twoFactorEnableRevokesTokens", { count: activeApiTokens })}
        </Notice>
      ) : null}
    </>
  );
}
