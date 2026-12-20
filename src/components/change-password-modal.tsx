"use client";
import { startTransition, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { ChangePasswordFields, type PasswordChangeState } from "@/components/change-password-fields";
import { SubmitButton } from "@/components/submit-button";
import { Dialog } from "@/components/ui/dialog";
import { useI18n } from "@/lib/i18n/use-locale";

const POST_SUCCESS_CLOSE_DELAY_MS = 1200;

export function usePasswordChange({ refreshOnSuccess = true } = {}) {
  const router = useRouter();
  const { t } = useI18n();
  const [state, setState] = useState<PasswordChangeState>({});

  async function submit(data: FormData) {
    try {
      const result = await api.post<PasswordChangeState>("/api/account/password", {
        currentPassword: data.get("currentPassword"),
        newPassword: data.get("newPassword"),
        confirmPassword: data.get("confirmPassword"),
      });
      startTransition(() => setState(result));
      if (result.success && refreshOnSuccess) router.refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        router.push("/login?next=%2Faccount%2Fpassword");
        return;
      }
      startTransition(() => setState({ error: getErrorMessage(error, t("accountPasswordPage.action.errorFallback")) }));
    }
  }
  return { state, submit };
}

export function ChangePasswordModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { state, submit } = usePasswordChange();
  const { t } = useI18n();
  const [formKey, setFormKey] = useState(0);

  // Close after a short success flash so password fields are not left filled in an open modal.
  useEffect(() => {
    if (!open || !state.success) return;
    const timer = setTimeout(() => {
      setFormKey((value) => value + 1);
      onClose();
    }, POST_SUCCESS_CLOSE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [open, state.success, onClose]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("common.editPassword")}
      description={t("common.changePasswordDescription")}
      closeLabel={t("common.closeChangePasswordModal")}
    >
      <form key={formKey} action={submit} className="grid gap-4">
        <ChangePasswordFields state={state} />
        <div className="flex justify-end gap-2 pt-1">
          <ActionButton type="button" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </ActionButton>
          <SubmitButton pendingLabel={t("changePassword.saving")}>
            {t("common.saveNewPassword")}
          </SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}
