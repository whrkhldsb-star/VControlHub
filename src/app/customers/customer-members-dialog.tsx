"use client";

import { useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState } from "@/components/page-shell";
import { Dialog } from "@/components/ui/dialog";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { identityTemplateName } from "@/lib/auth/identity-templates";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { userCreateHref } from "@/lib/ui/deep-links";
import type { Customer } from "./customers-client";
import type { IdentityTemplateInfo } from "../users/permission-option-page";
import { TemplatePermissions } from "../users/template-permissions";

type TemplateOption = { id: string; name: string; isBuiltin: boolean };
type Member = {
  joinedAt: string;
  identityTemplate: TemplateOption;
  user: { id: string; username: string; displayName: string | null; status: string };
};
type UnassignedAccount = { id: string; username: string; displayName: string | null };
type DirectoryUser = UnassignedAccount & { accountType: string; customer: unknown };
type DirectoryPage = { users: DirectoryUser[]; totalPages: number };

/** Accounts without a customer, filtered server-side; paged at 100 only for the rare huge directory. */
async function loadDirectory(signal: AbortSignal): Promise<DirectoryUser[]> {
  const users: DirectoryUser[] = [];
  for (let page = 1, totalPages = 1; page <= totalPages && page <= 50; page++) {
    const data = await api.get<DirectoryPage>(`/api/users?unassigned=1&page=${page}&pageSize=100`, { signal });
    users.push(...data.users);
    totalPages = data.totalPages ?? 1;
  }
  return users;
}

export function CustomerMembersDialog({ customer, onClose, onChanged }: { customer: Customer; onClose: () => void; onChanged: () => void }) {
  const { t } = useI18n();
  // A new account for this customer is made on the users page, by those who may: the form opens with it chosen.
  const canManageUsers = useGateRoute().can("user:manage");
  const [addUserId, setAddUserId] = useState("");
  const [addTemplateId, setAddTemplateId] = useState("identity:viewer");
  const memberAction = useAsyncAction();
  const busy = memberAction.busyKey !== null;
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  // Removing a member deletes their server and storage grants and revokes the share links they made: one
  // click on a red button next to the template picker did all of that without a question.
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // The template picked for a member before Apply: changing the picker used to change the member's role at once,
  // so scrolling over it or arrowing through it rewrote their permissions.
  const [pendingTemplates, setPendingTemplates] = useState<Record<string, string>>({});
  const base = `/api/teams/${encodeURIComponent(customer.id)}/members`;

  const roster = useApiResource({
    key: base,
    fetcher: async (signal) => {
      const [memberData, templateData, directory] = await Promise.all([
        api.get<{ members: Member[] }>(base, { signal }),
        api.get<{ templates: IdentityTemplateInfo[] }>("/api/identity-templates", { signal }),
        loadDirectory(signal),
      ]);
      const free: UnassignedAccount[] = directory.filter((user) => user.accountType === "customer" && !user.customer);
      return { members: memberData.members, templates: templateData.templates, unassigned: free };
    },
    keepPreviousData: true,
    onSuccess: ({ unassigned: free }) => setAddUserId((current) => free.some((user) => user.id === current) ? current : (free[0]?.id ?? "")),
    onError: (error) => setMessage({ tone: "danger", text: getErrorMessage(error, t("customersPage.error.members")) }),
  });
  // A roster that could not be read shows no members, next to the reason.
  const members = roster.error !== null ? [] : roster.data?.members ?? null;
  const templates = roster.data?.templates ?? [];
  const unassigned = roster.data?.unassigned ?? [];
  const load = roster.reload;

  async function run(action: () => Promise<unknown>, success: string) {
    setMessage(null);
    await memberAction.run("member", async () => {
      await action();
      setMessage({ tone: "success", text: success });
      await load();
      onChanged();
    }, { fallback: t("customersPage.error.members"), onError: (text) => {
      setMessage({ tone: "danger", text });
      void load();
    } });
  }

  async function confirmRemove() {
    if (!removeTarget) return;
    const member = removeTarget;
    setRemoveError(null);
    // A refusal stays in the confirmation, which is still open over the list.
    await memberAction.run("remove", async () => {
      await api.delete(`${base}/${encodeURIComponent(member.user.id)}`);
      setRemoveTarget(null);
      setMessage({ tone: "success", text: t("customersPage.memberRemoved", { name: member.user.username }) });
      await load();
      onChanged();
    }, { fallback: t("customersPage.error.members"), onError: setRemoveError });
  }


  return (
    <Dialog
      open
      size="lg"
      onClose={onClose}
      busy={busy}
      eyebrow={customer.name}
      title={t("customersPage.membersTitle")}
      description={t("customersPage.membersHint")}
      closeLabel={t("common.close")}
      footer={<ActionButton variant="secondary" onClick={onClose}>{t("common.close")}</ActionButton>}
    >
      <div className="space-y-5">
        {message && <Notice tone={message.tone} compact>{message.text}</Notice>}
        {members === null ? <InlineLoading label={t("common.loading")} /> : members.length === 0 ? (
          <EmptyState>{t("customersPage.noMembers")}</EmptyState>
        ) : (
          <ul className="divide-y divide-[var(--border-subtle)]">
            {members.map((member) => {
              const chosen = pendingTemplates[member.user.id] ?? member.identityTemplate.id;
              const changed = chosen !== member.identityTemplate.id;
              return (
                <li key={member.user.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 text-sm">
                    <span className="font-medium text-[var(--text-primary)]">{member.user.displayName ?? member.user.username}</span>
                    <span className="ml-2 text-xs text-[var(--text-muted)]">@{member.user.username}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={t("usersPerm.account.template")}
                      value={chosen}
                      disabled={busy}
                      onChange={(event) => setPendingTemplates((current) => ({ ...current, [member.user.id]: event.target.value }))}
                      className={cn(UI_INPUT, "w-auto min-h-9 text-sm")}
                    >
                      {templates.map((template) => <option key={template.id} value={template.id}>{identityTemplateName(template, t)}</option>)}
                    </select>
                    {changed ? (
                      <ActionButton
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        aria-label={t("customersPage.applyTemplateNamed", { name: member.user.username })}
                        onClick={() => void run(
                          async () => {
                            await api.patch(`${base}/${encodeURIComponent(member.user.id)}`, { identityTemplateId: chosen });
                            setPendingTemplates((current) => {
                              const next = { ...current };
                              delete next[member.user.id];
                              return next;
                            });
                          },
                          t("customersPage.memberUpdated", { name: member.user.username }),
                        )}
                      >
                        {t("customersPage.applyTemplate")}
                      </ActionButton>
                    ) : null}
                    <ActionButton size="sm" variant="danger" disabled={busy} onClick={() => { setRemoveError(null); setRemoveTarget(member); }}>
                      {t("customersPage.action.removeMember")}
                    </ActionButton>
                  </div>
                  {changed && <TemplatePermissions template={templates.find(template => template.id === chosen)} />}
                </li>
              );
            })}
          </ul>
        )}

        <section data-inset className="space-y-3 p-4">
          <h4 className="ui-title-group">{t("customersPage.addMember")}</h4>
          {unassigned.length === 0 ? (
            <p className="text-xs text-[var(--text-muted)]">{t("customersPage.noUnassigned")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label={t("customersPage.addMemberAccount")} value={addUserId} onChange={(e) => setAddUserId(e.target.value)} className={cn(UI_INPUT, "w-auto min-h-9 text-sm")}>
                {unassigned.map((user) => <option key={user.id} value={user.id}>{user.displayName ?? user.username} (@{user.username})</option>)}
              </select>
              <select aria-label={t("usersPerm.account.template")} value={addTemplateId} onChange={(e) => setAddTemplateId(e.target.value)} className={cn(UI_INPUT, "w-auto min-h-9 text-sm")}>
                {templates.map((template) => <option key={template.id} value={template.id}>{identityTemplateName(template, t)}</option>)}
              </select>
              <ActionButton size="sm" variant="primary" disabled={busy || !addUserId} onClick={() => void run(
                () => api.post(base, { userId: addUserId, identityTemplateId: addTemplateId, onlyIfUnassigned: true }),
                t("customersPage.memberAdded"),
              )}>{t("customersPage.action.addMember")}</ActionButton>
              <TemplatePermissions template={templates.find(template => template.id === addTemplateId)} />
            </div>
          )}
          {canManageUsers ? (
            <ButtonLink href={userCreateHref(customer.id)} size="sm" variant="secondary">{t("customersPage.createAccount")}</ButtonLink>
          ) : null}
        </section>
      </div>
      <ConfirmDialog
        open={removeTarget !== null}
        title={t("customersPage.removeMember.title", { name: removeTarget?.user.displayName ?? removeTarget?.user.username ?? "" })}
        description={t("customersPage.removeMember.confirm", { name: removeTarget?.user.username ?? "", customer: customer.name })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("customersPage.action.removeMember")}
        busy={busy}
        error={removeError}
        closeOnBackdrop={false}
        onCancel={() => { if (!busy) setRemoveTarget(null); }}
        onConfirm={() => void confirmRemove()}
      />
    </Dialog>
  );
}
