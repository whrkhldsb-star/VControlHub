"use client";
import { createContext, useActionState, useContext, useEffect, useState, type ReactNode } from "react";
import { ActionButton } from "@/components/action-button";
import { ChangePasswordFields, type PasswordChangeState } from "@/components/change-password-fields";
import { SubmitButton } from "@/components/submit-button";
import { Dialog } from "@/components/ui/dialog";
import { useI18n } from "@/lib/i18n/use-locale";

type PasswordAction = (previous: PasswordChangeState, data: FormData) => Promise<PasswordChangeState>;
const PasswordActionContext = createContext<PasswordAction | null>(null);
const POST_SUCCESS_CLOSE_DELAY_MS = 1200;

export function PasswordActionProvider({ action, children }: { action: PasswordAction; children: ReactNode }) {
  return <PasswordActionContext.Provider value={action}>{children}</PasswordActionContext.Provider>;
}

function usePasswordAction() {
  const action = useContext(PasswordActionContext);
  if (!action) throw new Error("ChangePasswordModal requires PasswordActionProvider");
  return action;
}

export function ChangePasswordModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const action = usePasswordAction();
  const [state, formAction] = useActionState(action, {});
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
      <form key={formKey} action={formAction} className="grid gap-4">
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

