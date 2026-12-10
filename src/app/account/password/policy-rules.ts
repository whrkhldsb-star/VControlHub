import type { PasswordPolicy } from "@/lib/auth/password-policy";
import { t, type Locale } from "@/lib/i18n/translations";

/**
 * The platform's password rules as sentences, in the order a new password is checked against them. A forced
 * change adds the one rule only it has: the temporary password cannot be kept.
 */
export function passwordPolicyRules(policy: PasswordPolicy, locale: Locale, forced: boolean): string[] {
  return [
    t("accountPasswordPage.policy.minLength", locale, { min: policy.minLength }),
    policy.requireUppercase ? t("accountPasswordPage.policy.uppercase", locale) : null,
    policy.requireNumber ? t("accountPasswordPage.policy.digit", locale) : null,
    policy.requireSpecial ? t("accountPasswordPage.policy.special", locale) : null,
    forced ? t("accountPasswordPage.policy.notTemporary", locale) : null,
  ].filter((rule): rule is string => Boolean(rule));
}
