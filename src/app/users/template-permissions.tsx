"use client";

import { Notice } from "@/components/ui-primitives";
import { resolveSessionPermissions } from "@/lib/auth/identity-templates";
import { groupPermissionsByDomain, permissionLabelKey } from "@/lib/auth/permission-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import type { IdentityTemplateInfo } from "./permission-option-page";

/** Preview the same customer grants as a signed-in account, including directory access. */
export function TemplatePermissions({ template }: { template?: IdentityTemplateInfo | null }) {
  const { t } = useI18n();
  if (!template?.permissions) return null;
  const permissions = resolveSessionPermissions({
    roles: [], accountPermissions: [], identityPermissions: template.permissions,
  });
  const groups = groupPermissionsByDomain(permissions);
  const separator = t("common.listSeparator");
  const otherAreas = groups.filter(group => !["storage", "media", "share"].includes(group.domain));
  const files = template.isBuiltin && template.id === "identity:files";
  const viewer = template.isBuiltin && template.id === "identity:viewer";

  return (
    <div data-inset className="w-full min-w-0 space-y-2 p-3" aria-live="polite">
      <h5 className="ui-label">{t("usersPerm.account.effective")}</h5>
      {files && otherAreas.length > 0 && (
        <Notice tone="warning" compact>
          {t("usersPerm.account.beyondFiles", { areas: otherAreas.map(group => t(group.labelKey)).join(separator) })}
        </Notice>
      )}
      {viewer && permissions.includes("ticket:create") && (
        <Notice tone="info" compact>{t("usersPerm.account.viewerTickets")}</Notice>
      )}
      <dl className="grid gap-x-5 gap-y-1.5 text-xs leading-5 sm:grid-cols-2">
        {groups.map(group => (
          <div key={group.domain} className="flex gap-2">
            <dt className="shrink-0 font-medium text-[var(--text-primary)]">{t(group.labelKey)}</dt>
            <dd className="min-w-0 break-words text-[var(--text-secondary)]">
              {group.permissions.map(permission => {
                if (permission === "ticket:manage") return t("usersPerm.account.manageTickets");
                if (permission === "server:read") return t("usersPerm.account.readServers");
                return t(permissionLabelKey(permission));
              }).join(separator)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
