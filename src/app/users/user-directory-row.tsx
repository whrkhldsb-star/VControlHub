import { ActionButton, ButtonLink } from "@/components/action-button";
import { ListRow } from "@/components/page-shell";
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
      <div className="flex flex-wrap gap-2 shrink-0">
        {canManage && user.id !== currentUserId && <ActionButton size="sm"
          variant="outline"
          onClick={() => actions.editPermissions(user)}>{t("usersPage.action.permissions")}</ActionButton>}
        {canManage ? (
          <>
            <ActionButton size="sm"
              variant="secondary"
              aria-label={t("usersPage.action.renameAria", { name: user.username })}
              onClick={() => actions.rename(user)}>
              {t("usersPage.action.rename")}
            </ActionButton>
            {/* One's own password is changed where the current one is asked for, not reset blind from here
                (which also signed the administrator out of every session). */}
            {user.id === currentUserId ? (
              <ButtonLink size="sm" variant="secondary" href="/account/password">
                {t("usersPage.action.changeOwnPassword")}
              </ButtonLink>
            ) : (
              <ActionButton size="sm"
                variant="warning"
                onClick={() => actions.resetPassword(user)}>
                {t("usersPage.action.resetPassword")}
              </ActionButton>
            )}
            {user.id !== currentUserId ? (
              <ActionButton size="sm"
                variant={user.loginLockedUntil ? "warning" : "outline"}
                title={t("usersPage.unlock.hint")}
                loading={unlockingUserId === user.id}
                disabled={unlockingUserId !== null}
                onClick={() => void actions.unlockLogin(user)}>
                {t("usersPage.action.unlockLogin")}
              </ActionButton>
            ) : null}
            {user.twoFactorEnabled && user.id !== currentUserId ? (
              <ActionButton size="sm"
                variant="warning"
                onClick={() => actions.resetTwoFactor(user)}>
                {t("usersPage.action.resetTwoFactor")}
              </ActionButton>
            ) : null}
            {user.status !== "DISABLED" ? (
              user.id !== currentUserId && (
                <ActionButton size="sm"
                  variant="danger"
                  onClick={() => actions.disable(user)}
                  disabled={togglingUserId !== null}>
                  {t("usersPage.action.disable")}
                </ActionButton>
              )
            ) : (
              user.id !== currentUserId && (
                <ActionButton size="sm"
                  variant="success"
                  onClick={() => actions.enable(user)}
                  disabled={togglingUserId !== null}>
                  {t("usersPage.action.enable")}
                </ActionButton>
              )
            )}
          </>
        ) : (
          <span className="text-xs text-[var(--text-muted)]">{t("usersPage.action.readonly")}</span>
        )}
      </div>
    </ListRow>
  );
}
