import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UserPermissionPanel } from "./user-permission-panel";
import {
  OneTimePasswordDialog,
  UsersDisplayNameDialog,
  UsersResetPasswordDialog,
  type IdentityTemplateOption,
  type PasswordRules,
} from "./users-forms";

export type UserInfo = {
  id: string;
  username: string;
  displayName: string | null;
  status: string;
  mustChangePassword: boolean;
  /** Sent to platform administrators only; absent for everyone else. */
  twoFactorEnabled?: boolean;
  createdAt: string;
  accountType: "admin" | "customer";
  customer: { id: string; name: string; deleted: boolean } | null;
  identityTemplate: IdentityTemplateOption | null;
  /** Locked for every address until then (sent to those who may lift it); null when it is not. */
  loginLockedUntil?: string | null;
};

export function useUserAccountActions(fetchUsers: () => Promise<void>, passwordRules?: PasswordRules) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const [editingPermissionsUser, setEditingPermissionsUser] = useState<UserInfo | null>(null);
  // The password just set for an account, shown once with a copy button (create and reset).
  const [oneTimePassword, setOneTimePassword] = useState<{ username: string; password: string } | null>(null);

  const [togglingUserId, setTogglingUserId] = useState<string | null>(null);
  // Disabling signs the account out everywhere: it is asked first, and a refusal is shown in that dialog.
  const [disableTarget, setDisableTarget] = useState<UserInfo | null>(null);
  const [disableError, setDisableError] = useState<string | null>(null);

  const handleToggleStatus = async ({ id: userId, status: currentStatus, username }: UserInfo) => {
    if (togglingUserId) return;
    const action = currentStatus === "DISABLED" ? "enable" : "disable";
    setTogglingUserId(userId);
    setDisableError(null);
    try {
      await api.patch("/api/users", { userId, action });
      const successKey = action === "enable" ? "usersPage.success.enabled" : "usersPage.success.disabled";
      addToast("success", t(successKey, { name: username }));
      setDisableTarget(null);
      await fetchUsers();
    } catch (err) {
      const errKey = action === "enable" ? "usersPage.error.enableFailed" : "usersPage.error.disableFailed";
      const message = getErrorMessage(err, t(errKey, { name: username }));
      if (action === "disable") setDisableError(message);
      else addToast("error", message);
    } finally {
      setTogglingUserId(null);
    }
  };

  const [resetPasswordUser, setResetPasswordUser] = useState<UserInfo | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState("");
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // Two-factor reset: for an owner who lost the authenticator and the recovery codes. The sign-in page sends
  // them to a platform administrator, and this is that administrator's button.
  const [resetTwoFactorUser, setResetTwoFactorUser] = useState<UserInfo | null>(null);
  const [resettingTwoFactor, setResettingTwoFactor] = useState(false);
  const [resetTwoFactorError, setResetTwoFactorError] = useState<string | null>(null);

  const handleResetTwoFactor = async () => {
    if (!resetTwoFactorUser) return;
    setResettingTwoFactor(true);
    setResetTwoFactorError(null);
    try {
      await api.patch("/api/users", { userId: resetTwoFactorUser.id, action: "reset_2fa" });
      addToast("success", t("usersPage.success.twoFactorReset", { name: resetTwoFactorUser.username }));
      setResetTwoFactorUser(null);
      await fetchUsers();
    } catch (err) {
      setResetTwoFactorError(getErrorMessage(err, t("usersPage.error.twoFactorResetFailed", { name: resetTwoFactorUser.username })));
    } finally {
      setResettingTwoFactor(false);
    }
  };

  const handleResetPassword = async () => {
    if (!resetPasswordUser || !resetPasswordValue) return;
    setResetting(true);
    setResetError(null);
    try {
      await api.patch("/api/users", { userId: resetPasswordUser.id, action: "reset_password", newPassword: resetPasswordValue });
      addToast("success", t("usersPage.success.passwordReset", { name: resetPasswordUser.username }));
      setOneTimePassword({ username: resetPasswordUser.username, password: resetPasswordValue });
      setResetPasswordUser(null);
      setResetPasswordValue("");
      // The reset sets mustChangePassword; without a refetch the row keeps
      // showing the stale badge until the page is reloaded.
      await fetchUsers();
    } catch (err) {
      // In the dialog the password was typed in, which stays open to correct it.
      setResetError(getErrorMessage(err, t("usersPage.error.resetFailed", { name: resetPasswordUser.username })));
    } finally {
      setResetting(false);
    }
  };

  // The display name, changed in place: it was set once at creation and could not be corrected afterwards.
  const [renameUser, setRenameUser] = useState<UserInfo | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const handleRename = async (displayName: string) => {
    if (!renameUser || renaming) return;
    const target = renameUser;
    setRenaming(true);
    setRenameError(null);
    try {
      await api.patch("/api/users", { userId: target.id, action: "update_display_name", displayName });
      addToast("success", t("usersPage.success.renamed", { name: target.username }));
      setRenameUser(null);
      await fetchUsers();
    } catch (err) {
      // In the dialog the name was typed in, which stays open to correct it.
      setRenameError(getErrorMessage(err, t("usersPage.error.renameFailed", { name: target.username })));
    } finally {
      setRenaming(false);
    }
  };

  // Lifting a sign-in lockout: an owner locked out by failed sign-ins (from anywhere, for the whole account) had to
  // wait it out. Changes nothing else of the account, so it is not asked first.
  const [unlockingUserId, setUnlockingUserId] = useState<string | null>(null);
  const handleUnlockLogin = async (user: UserInfo) => {
    if (unlockingUserId) return;
    setUnlockingUserId(user.id);
    try {
      await api.patch("/api/users", { userId: user.id, action: "unlock_login" });
      addToast("success", t("usersPage.success.unlocked", { name: user.username }));
      await fetchUsers();
    } catch (err) {
      addToast("error", getErrorMessage(err, t("usersPage.error.unlockFailed", { name: user.username })));
    } finally {
      setUnlockingUserId(null);
    }
  };

  const rowActions = {
    togglingUserId,
    unlockingUserId,
    editPermissions: setEditingPermissionsUser,
    rename(user: UserInfo) {
      setRenameError(null);
      setRenameUser(user);
    },
    resetPassword(user: UserInfo) {
      setResetPasswordUser(user);
      setResetPasswordValue("");
      setResetError(null);
    },
    resetTwoFactor(user: UserInfo) {
      setResetTwoFactorError(null);
      setResetTwoFactorUser(user);
    },
    disable(user: UserInfo) {
      setDisableError(null);
      setDisableTarget(user);
    },
    enable: handleToggleStatus,
    unlockLogin: handleUnlockLogin,
  };

  const dialogs = (
    <>
      {editingPermissionsUser && (
        <UserPermissionPanel
          userId={editingPermissionsUser.id}
          username={editingPermissionsUser.username}
          onClose={() => setEditingPermissionsUser(null)}
          onSaved={fetchUsers}
        />
      )}
      {renameUser && (
        <UsersDisplayNameDialog
          t={t}
          username={renameUser.username}
          displayName={renameUser.displayName}
          saving={renaming}
          error={renameError}
          onCancel={() => { if (!renaming) setRenameUser(null); }}
          onSave={(displayName) => void handleRename(displayName)}
        />
      )}
      {resetPasswordUser && (
        <UsersResetPasswordDialog
          t={t}
          username={resetPasswordUser.username}
          password={resetPasswordValue}
          setPassword={(value) => { setResetPasswordValue(value); setResetError(null); }}
          error={resetError}
          passwordRules={passwordRules}
          resetting={resetting}
          onCancel={() => setResetPasswordUser(null)}
          onConfirm={handleResetPassword}
        />
      )}
      {oneTimePassword ? (
        <OneTimePasswordDialog
          t={t}
          username={oneTimePassword.username}
          password={oneTimePassword.password}
          onClose={() => setOneTimePassword(null)}
        />
      ) : null}
      <ConfirmDialog
        open={resetTwoFactorUser !== null}
        title={t("usersPage.twoFactorReset.title", { name: resetTwoFactorUser?.username ?? "" })}
        description={t("usersPage.twoFactorReset.confirm", { name: resetTwoFactorUser?.username ?? "" })}
        cancelLabel={t("usersPage.action.cancel")}
        confirmLabel={t("usersPage.action.resetTwoFactor")}
        busy={resettingTwoFactor}
        error={resetTwoFactorError}
        onCancel={() => { if (!resettingTwoFactor) setResetTwoFactorUser(null); }}
        onConfirm={() => void handleResetTwoFactor()}
        closeOnBackdrop={false}
      />
      <ConfirmDialog
        open={disableTarget !== null}
        title={t("usersPage.disable.title")}
        description={t("usersPage.disable.confirm", { name: disableTarget?.username ?? "" })}
        cancelLabel={t("usersPage.action.cancel")}
        confirmLabel={t("usersPage.action.disable")}
        busy={togglingUserId !== null}
        error={disableError}
        onCancel={() => { if (!togglingUserId) setDisableTarget(null); }}
        onConfirm={() => { if (disableTarget) void handleToggleStatus(disableTarget); }}
        closeOnBackdrop={false}
      />
    </>
  );

  return { rowActions, dialogs, setOneTimePassword };
}

export type UserRowActions = ReturnType<typeof useUserAccountActions>["rowActions"];
