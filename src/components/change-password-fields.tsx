"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { PasswordField } from "@/components/password-field";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

export type PasswordChangeState = { error?: string; success?: string };

export function ChangePasswordFields({
  state,
  rules,
  successDetail,
}: {
  state: PasswordChangeState;
  rules?: string[];
  successDetail?: ReactNode;
}) {
  const { t } = useI18n();
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.error) errorRef.current?.scrollIntoView?.({ block: "center" });
  }, [state]);

  return (
    <>
      <input type="text" name="username" autoComplete="username" className="hidden" tabIndex={-1} aria-hidden="true" />
      <div className="grid gap-4">
        <PasswordField
          label={t("changePassword.currentPassword")}
          name="currentPassword"
          autoComplete="current-password"
          placeholder={t("changePassword.currentPasswordPlaceholder")}
          description={t("changePassword.currentPasswordDesc")}
        />
        <PasswordField
          label={t("changePassword.newPassword")}
          name="newPassword"
          autoComplete="new-password"
          placeholder={rules?.[0]}
          description={rules?.length
            ? [t("accountPasswordPage.policy.title"), ...rules].join(" · ")
            : t("changePassword.newPasswordDesc")}
        />
        <PasswordField
          label={t("changePassword.confirmPassword")}
          name="confirmPassword"
          autoComplete="new-password"
          placeholder={t("changePassword.confirmPasswordPlaceholder")}
          description={t("changePassword.confirmPasswordDesc")}
        />
      </div>
      {state.error ? <div ref={errorRef}><Notice tone="danger">{state.error}</Notice></div> : null}
      {state.success ? <Notice tone="success">{state.success}{successDetail}</Notice> : null}
    </>
  );
}
