import { ListRow } from "@/components/page-shell";
import { RowActions } from "@/components/row-actions-menu";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { identityTemplateName } from "@/lib/auth/identity-templates";
import { formatDate, formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { statusLabel, statusTone } from "./users-forms";
import type { UserInfo, UserRowActions } from "./use-user-account-actions";

export function UserDirectoryRow({
  user,
  canManage,
  currentUserId,
  actions,
}: {
  user: UserInfo;
  canManage: boolean;
  currentUserId: string;
  actions: UserRowActions;
}) {
  const { t, locale } = useI18n();
  const { unlockingUserId, togglingUserId } = actions;
  const self = user.id === currentUserId;

  return (
    <ListRow className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="flex items-center gap-3">
          <span className="text-[var(--text-primary)] font-medium">{user.displayName ?? user.username}</span>
          <StatusBadge tone={statusTone(user.status)}>
            {statusLabel(user.status, t)}
          </StatusBadge>
          {user.mustChangePassword && user.status === "ACTIVE" ? <StatusBadge tone="warning">{t("usersPage.status.mustChange")}</StatusBadge> : null}
          {user.twoFactorEnabled ? <StatusBadge tone="success">{t("usersPage.status.twoFactor")}</StatusBadge> : null}
          {user.loginLockedUntil ? (
            <StatusBadge tone="danger" title={t("usersPage.status.loginLockedUntil", { time: formatDateTime(user.loginLockedUntil, locale) })}>
              {t("usersPage.status.loginLocked")}
            </StatusBadge>
          ) : null}
        </div>
        <div className="mt-1 flex items-center gap-2 text-xs text-[var(--text-secondary)]">
          <span>@{user.username}</span>
          <span>·</span>
          <span>{formatDate(user.createdAt, locale)}</span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {user.accountType === "admin" ? (
            <Badge tone="accent">{t("usersPerm.account.type.admin")}</Badge>
          ) : user.customer ? (
            <>
              <Badge tone={user.customer.deleted ? "warning" : "neutral"}>
                {user.customer.deleted ? t("usersPage.customerDeleted", { name: user.customer.name }) : user.customer.name}
              </Badge>
              {user.identityTemplate && <Badge tone="neutral">{identityTemplateName(user.identityTemplate, t)}</Badge>}
            </>
          ) : (
            <Badge tone="warning">{t("usersPage.noCustomer")}</Badge>
          )}
        </div>
      </div>
      {canManage ? (
        <RowActions
          name={user.displayName ?? user.username}
          primary={!self && { label: t("usersPage.action.permissions"), onSelect: () => actions.editPermissions(user) }}
          items={[
            { label: t("usersPage.action.rename"), onSelect: () => actions.rename(user) },
            // One's own password is changed where the current one is asked for, not reset blind from here
            // (which also signed the administrator out of every session).
            self && { label: t("usersPage.action.changeOwnPassword"), href: "/account/password" },
            // The page sees only a lock on the whole account: a lock on a single address (the owner mistyping at
            // home) is lifted by the same action but never shown, so the action is in the menu of every account.
            !self && {
              label: t("usersPage.action.unlockLogin"),
              onSelect: () => void actions.unlockLogin(user),
              note: t("usersPage.unlock.hint"),
              disabled: unlockingUserId !== null,
              busy: unlockingUserId === user.id,
            },
            user.status === "DISABLED" && !self && {
              label: t("usersPage.action.enable"),
              onSelect: () => actions.enable(user),
              disabled: togglingUserId !== null,
              busy: togglingUserId === user.id,
            },
            !self && { label: t("usersPage.action.resetPassword"), onSelect: () => actions.resetPassword(user), danger: true },
            user.twoFactorEnabled && !self && { label: t("usersPage.action.resetTwoFactor"), onSelect: () => actions.resetTwoFactor(user), danger: true },
            user.status !== "DISABLED" && !self && {
              label: t("usersPage.action.disable"),
              onSelect: () => actions.disable(user),
              disabled: togglingUserId !== null,
              busy: togglingUserId === user.id,
              danger: true,
            },
          ]}
        />
      ) : (
        <span className="text-xs text-[var(--text-muted)]">{t("usersPage.action.readonly")}</span>
      )}
    </ListRow>
  );
}
