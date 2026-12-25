"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { ChangePasswordFields } from "@/components/change-password-fields";
import { findNavLocation } from "@/components/nav-items";
import { SubmitButton } from "@/components/submit-button";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { safeRelativeRedirectPath } from "@/lib/http/redirect-path";
import { useI18n } from "@/lib/i18n/use-locale";

import { usePasswordChange } from "@/components/change-password-modal";

const POST_SUCCESS_REDIRECT_DELAY_MS = 1500;

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * What the page the form goes on to is called, so that the countdown and its button say where they lead: the
 * security page sends people here and back again, and "dashboard" was said whatever `?next=` held. Null when
 * the page has no name in the navigation.
 */
function destinationLabel(path: string, t: Translate): string | null {
  const pathname = path.split(/[?#]/)[0] || "/";
  if (pathname === "/account/security") return t("shell.crumb.accountSecurity");
  const location = findNavLocation(pathname);
  if (!location) return null;
  const label = t(location.item.labelKey);
  return label === location.item.labelKey ? location.item.fallbackLabel : label;
}

function continueAfterChange(forced: boolean, router: ReturnType<typeof useRouter>, path: string) {
  if (forced) window.location.replace(path);
  else router.push(path);
}

export function ChangePasswordForm({ forced = false, rules }: { forced?: boolean; rules?: string[] }) {
  const { t } = useI18n();
  // Refreshing the restricted layout would unmount the form before the success countdown finishes.
  const { state, submit } = usePasswordChange({ refreshOnSuccess: !forced });
  // A refused change keeps what was typed: React empties the fields after every answer of the action.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));
  const router = useRouter();
  const searchParams = useSearchParams();
  const [countdown, setCountdown] = useState<number | null>(null);
  // The home page (the dashboard) unless the page that sent the person here asked to be returned to.
  const safeNext = safeRelativeRedirectPath(searchParams.get("next"));
  const destination = destinationLabel(safeNext, t);

  // 改密成功后自动跳到 dashboard (默认 "/", 尊重 ?next=). 给用户 1.5s 看 success message 再跳.
  useEffect(() => {
    if (!state.success) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- success → 启动 countdown + 1.5s 后的 setTimeout 跳转; 业务上需要 setState-in-effect 来同步启动客户端计时器
    setCountdown(POST_SUCCESS_REDIRECT_DELAY_MS / 1000);
    const interval = setInterval(() => {
      setCountdown((current) => (current === null ? null : Math.max(0, current - 1)));
    }, 1000);
    const timer = setTimeout(() => {
      clearInterval(interval);
      continueAfterChange(forced, router, safeNext);
    }, POST_SUCCESS_REDIRECT_DELAY_MS);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [state.success, forced, router, safeNext]);

  return (
    <div className="grid gap-3">
    <form ref={formRef} action={submit} onSubmit={captureBeforeSubmit} data-card className="grid gap-4 p-6">
      <div>
        <h2 className="ui-title-section">{t("common.editPassword")}</h2>
        <p className="mt-2 text-sm text-[var(--text-secondary)]">
          {t("common.changePasswordDescription")}
        </p>
      </div>

      <ChangePasswordFields
        state={state}
        rules={rules}
        successDetail={countdown !== null && countdown > 0 ? (
          <span className="ml-2 text-[var(--text-muted)]">
            {destination
              ? t("accountPasswordPage.redirectCountdown", { seconds: countdown, destination })
              : t("accountPasswordPage.redirectCountdownGeneric", { seconds: countdown })}
          </span>
        ) : null}
      />

      <div className="flex items-center justify-end gap-3">
        {state.success ? (
          <ActionButton
            variant="outline"
            onClick={() => continueAfterChange(forced, router, safeNext)}
          >
            {destination ? t("accountPasswordPage.redirectNow", { destination }) : t("accountPasswordPage.redirectNowGeneric")}
          </ActionButton>
        ) : null}
        <SubmitButton pendingLabel={t("changePassword.saving")}>{t("common.saveNewPassword")}</SubmitButton>
      </div>
    </form>
  </div>
  );
}
