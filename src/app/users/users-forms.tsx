"use client";

import { useState } from "react";

import { SurfacePanel } from "@/components/page-shell";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { copyText } from "@/lib/ui/clipboard";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Check, Copy, Eye, EyeOff } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";

import { FormField, Notice, SegmentedControl } from "@/components/ui-primitives";
import { identityTemplateName } from "@/lib/auth/identity-templates";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { generateStrongPassword } from "@/lib/user/generate-password";
import { USER_DISPLAY_NAME_MAX } from "@/lib/user/limits";
import type { IdentityTemplateInfo } from "./permission-option-page";
import { TemplatePermissions } from "./template-permissions";

type Translate = (k: string, vars?: Record<string, string | number>) => string;

/**
 * The temporary password an administrator sets: shown or hidden on request, and generated in one click to the
 * policy in force. The field used to be typed blind, so a typo locked the new owner out from the start.
 */
export function TemporaryPasswordField({
  t,
  id,
  label,
  labelHidden = false,
  value,
  onChange,
  minLength,
  ruleText,
  autoFocus,
  onEnter,
}: {
  t: Translate;
  id: string;
  label: string;
  /** The dialog's title already names the field: the label is for screen readers only. */
  labelHidden?: boolean;
  value: string;
  onChange: (value: string) => void;
  minLength?: number;
  ruleText?: string;
  autoFocus?: boolean;
  onEnter?: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const ruleId = `${id}-rule`;
  // "密码 *" names the field; the switch beside it is "显示密码", without the required mark.
  const fieldName = label.replace(/\s*\*$/, "");
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className={labelHidden ? "sr-only" : "ui-label"}>{label}</label>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <input
            id={id}
            type={visible ? "text" : "password"}
            autoComplete="new-password"
            spellCheck={false}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && onEnter) onEnter(); }}
            aria-describedby={ruleText ? ruleId : undefined}
            autoFocus={autoFocus}
            data-input className={cn(UI_INPUT, "pr-20 font-mono")}
          />
          <button
            type="button"
            aria-label={t(visible ? "changePassword.hideField" : "changePassword.showField", { label: fieldName })}
            aria-pressed={visible}
            onClick={() => setVisible((current) => !current)}
            className="absolute inset-y-1 right-1 flex items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            {visible ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
            {visible ? t("changePassword.hide") : t("changePassword.show")}
          </button>
        </div>
        <ActionButton
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            onChange(generateStrongPassword(minLength));
            // A generated password is read off the screen: show it.
            setVisible(true);
          }}
        >
          {t("usersPage.password.generate")}
        </ActionButton>
      </div>
      {ruleText ? <p id={ruleId} className="text-xs text-[var(--text-muted)]">{ruleText}</p> : null}
    </div>
  );
}

/**
 * The password just set, shown once with a copy button: the administrator has to hand it over, and after a reset
 * nothing else shows it again. Closed only on purpose (no backdrop click).
 */
export function OneTimePasswordDialog({ t, username, password, assignment, onClose }: {
  t: Translate; username: string; password: string; assignment?: string; onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <Dialog
      open
      onClose={onClose}
      closeOnBackdrop={false}
      title={t("usersPage.oneTime.title", { name: username })}
      description={t("usersPage.oneTime.desc")}
      footer={<ActionButton variant="primary" onClick={onClose}>{t("usersPage.oneTime.done")}</ActionButton>}
    >
      {assignment && <p className="mb-3 break-words text-sm">{assignment}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <code data-inset="" data-testid="one-time-password" className="min-w-0 flex-1 select-all break-all px-3 py-2 font-mono text-sm text-[var(--text-primary)]">{password}</code>
        <ActionButton
          type="button"
          size="sm"
          variant="secondary"
          icon={copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
          onClick={async () => {
            const ok = await copyText(password);
            setCopied(ok);
            setCopyFailed(!ok);
          }}
        >
          {copied ? t("usersPage.oneTime.copied") : t("usersPage.oneTime.copy")}
        </ActionButton>
      </div>
      {copyFailed ? <Notice tone="warning" compact className="mt-2">{t("usersPage.oneTime.copyFailed")}</Notice> : null}
    </Dialog>
  );
}
/** Subset of StatusBadge's StatusTone that the users page uses. */
export type Tone = "accent" | "success" | "warning" | "danger" | "neutral";

export function statusTone(status: string): Tone {
  if (status === "ACTIVE") return "success";
  if (status === "DISABLED") return "danger";
  return "warning";
}

export function statusLabel(status: string, t: (k: string, vars?: Record<string, string | number>) => string) {
  if (status === "ACTIVE") return t("usersPage.status.active");
  if (status === "DISABLED") return t("usersPage.status.disabled");
  if (status === "PENDING_PASSWORD_RESET") return t("usersPage.status.pending");
  return status;
}

export type CreateUserFormState = {
  username: string;
  displayName: string;
  password: string;
  accountType: "customer" | "admin";
  teamId: string;
  identityTemplateId: string;
};

export type CustomerOption = { id: string; name: string };
export type PasswordRules = { minLength: number; requireUppercase: boolean; requireNumber: boolean; requireSpecial: boolean };

/**
 * What a password has to have, from the policy in force. The fields said "at least 6 characters" whatever
 * the policy was, and its shortest allowed minimum is 8.
 */
export function passwordRuleText(rules: PasswordRules | undefined, t: (k: string, vars?: Record<string, string | number>) => string): string {
  if (!rules) return "";
  return [
    t("usersPage.passwordRule.min", { min: rules.minLength }),
    rules.requireUppercase ? t("usersPage.passwordRule.uppercase") : "",
    rules.requireNumber ? t("usersPage.passwordRule.digit") : "",
    rules.requireSpecial ? t("usersPage.passwordRule.special") : "",
  ].filter(Boolean).join(t("usersPage.passwordRule.separator"));
}
export type IdentityTemplateOption = { id: string; name: string; isBuiltin: boolean };

export function UsersCreateForm({
  t,
  createForm,
  setCreateForm,
  creating,
  onSubmit,
  customers,
  templates,
  optionsError,
  optionsLoaded = true,
  passwordRules,
  onCancel,
}: {
  t: (k: string, vars?: Record<string, string | number>) => string;
  createForm: CreateUserFormState;
  setCreateForm: React.Dispatch<React.SetStateAction<CreateUserFormState>>;
  creating: boolean;
  onSubmit: (assignment: string) => void;
  customers: CustomerOption[];
  templates: IdentityTemplateInfo[];
  /** Why the customers and identity templates could not be read. */
  optionsError?: string | null;
  /** The customers and templates have been read (or failed to): until then an empty list says nothing. */
  optionsLoaded?: boolean;
  passwordRules?: PasswordRules;
  /** Closes the form; the page asks first when something was typed. */
  onCancel?: () => void;
}) {
  const passwordRule = passwordRuleText(passwordRules, t);
  // A customer account belongs to a customer: with none yet, the submit button cannot be pressed — say why.
  const needsCustomer = createForm.accountType === "customer" && optionsLoaded && !optionsError && customers.length === 0;
  const customer = customers.find(item => item.id === createForm.teamId);
  const template = templates.find(item => item.id === createForm.identityTemplateId);
  const assignment = createForm.accountType === "admin" ? t("usersPerm.account.type.admin")
    : customer && template && t("usersPage.createdAssignment", { customer: customer.name, template: identityTemplateName(template, t) });
  return (
    <SurfacePanel className="mb-6" title={t("usersPage.action.create")}>
      {optionsError ? <Notice tone="danger" compact>{optionsError}</Notice> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="ui-label mb-1 block" htmlFor="createUserUsername">
            {t("usersPage.form.username")}
          </label>
          <input
            id="createUserUsername"
            type="text"
            value={createForm.username}
            onChange={(e) => setCreateForm((p) => ({ ...p, username: e.target.value }))}
            data-input className={cn(UI_INPUT)}
            placeholder={t("usersPage.form.usernamePlaceholder")}
          />
        </div>
        <div>
          <label className="ui-label mb-1 block" htmlFor="createUserDisplayName">
            {t("usersPage.form.displayName")}
          </label>
          <input
            id="createUserDisplayName"
            type="text"
            value={createForm.displayName}
            onChange={(e) => setCreateForm((p) => ({ ...p, displayName: e.target.value }))}
            data-input className={cn(UI_INPUT)}
            placeholder={t("usersPage.form.displayNamePlaceholder")}
          />
        </div>
        <div className="sm:col-span-2">
          <TemporaryPasswordField
            t={t}
            id="createUserPassword"
            label={t("usersPage.form.password")}
            value={createForm.password}
            onChange={(password) => setCreateForm((p) => ({ ...p, password }))}
            minLength={passwordRules?.minLength}
            ruleText={passwordRule || undefined}
          />
        </div>
      </div>
      <div>
        <span className="ui-label mb-2 block">{t("usersPage.form.accountType")}</span>
        <SegmentedControl
          ariaLabel={t("usersPage.form.accountType")}
          value={createForm.accountType}
          onChange={(type) => setCreateForm((p) => ({ ...p, accountType: type }))}
          options={(["customer", "admin"] as const).map((type) => ({ value: type, label: t(`usersPerm.account.type.${type}`) }))}
        />
        <p className="mt-1.5 text-xs leading-5 text-[var(--text-muted)]">{t(`usersPage.form.accountTypeHint.${createForm.accountType}`)}</p>
      </div>
      {needsCustomer ? (
        <Notice tone="warning" title={t("usersPage.noCustomers.title")}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>{t("usersPage.noCustomers.body")}</span>
            <ButtonLink href="/customers" size="sm" variant="secondary">{t("usersPage.noCustomers.action")}</ButtonLink>
          </div>
        </Notice>
      ) : null}
      {createForm.accountType === "customer" && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="ui-label mb-1 block" htmlFor="createUserCustomer">{t("usersPerm.account.customer")}</label>
            <select id="createUserCustomer" required value={customer?.id ?? ""} onChange={(e) => setCreateForm((p) => ({ ...p, teamId: e.target.value }))} className={cn(UI_INPUT)}>
              <option value="" disabled>{t("usersPage.chooseCustomer")}</option>
              {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
            </select>
          </div>
          <div>
            <label className="ui-label mb-1 block" htmlFor="createUserTemplate">{t("usersPerm.account.template")}</label>
            <select id="createUserTemplate" value={createForm.identityTemplateId} onChange={(e) => setCreateForm((p) => ({ ...p, identityTemplateId: e.target.value }))} className={cn(UI_INPUT)}>
              {templates.map((template) => <option key={template.id} value={template.id}>{identityTemplateName(template, t)}</option>)}
            </select>
          </div>
          <div className="sm:col-span-2"><TemplatePermissions template={template} /></div>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <ActionButton
          variant="primary"
          onClick={() => { if (assignment) onSubmit(assignment); }}
          disabled={creating || !createForm.username || !createForm.password || !assignment}>
          {creating ? t("usersPage.action.creating") : t("usersPage.action.confirm")}
        </ActionButton>
        {onCancel ? (
          <ActionButton variant="secondary" onClick={onCancel} disabled={creating}>
            {t("usersPage.action.cancel")}
          </ActionButton>
        ) : null}
      </div>
    </SurfacePanel>
  );
}

export function UsersResetPasswordDialog({
  t,
  username,
  password,
  setPassword,
  resetting,
  error,
  passwordRules,
  onCancel,
  onConfirm,
}: {
  t: (k: string, vars?: Record<string, string | number>) => string;
  username: string;
  password: string;
  setPassword: (value: string) => void;
  /** Why the last attempt was refused; shown here, where the password is corrected. */
  error?: string | null;
  passwordRules?: PasswordRules;
  resetting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const passwordRule = passwordRuleText(passwordRules, t);
  return (
    <Dialog
      open
      onClose={onCancel}
      busy={resetting}
      title={t("usersPage.resetPassword.title", { name: username })}
      description={t("usersPage.resetPassword.desc")}
      footer={<>
        <ActionButton variant="secondary" onClick={onCancel} disabled={resetting}>
          {t("usersPage.action.cancel")}
        </ActionButton>
        <ActionButton variant="warning" onClick={onConfirm} loading={resetting} disabled={!password}>
          {resetting ? t("usersPage.action.resetting") : t("usersPage.action.confirmReset")}
        </ActionButton>
      </>}
    >
      <TemporaryPasswordField
        t={t}
        id="resetPassword"
        label={t("usersPage.resetPassword.label")}
        labelHidden
        value={password}
        onChange={setPassword}
        minLength={passwordRules?.minLength}
        ruleText={passwordRule || undefined}
        autoFocus
        onEnter={() => { if (password && !resetting) onConfirm(); }}
      />
      {error ? <Notice tone="danger" compact className="mt-3">{error}</Notice> : null}
    </Dialog>
  );
}

/**
 * The display name of an account, changed in place: the directory showed it everywhere and offered no way to
 * correct it after the account was made. Saves only a changed name (an unchanged one closes without a request),
 * and asks before Cancel drops a typed one.
 */
export function UsersDisplayNameDialog({
  t,
  username,
  displayName,
  saving,
  error,
  onCancel,
  onSave,
}: {
  t: Translate;
  username: string;
  /** The name the account has now; null shows the username. */
  displayName: string | null;
  saving: boolean;
  /** Why the last save was refused; shown here, where the name is corrected. */
  error?: string | null;
  onCancel: () => void;
  onSave: (displayName: string) => void;
}) {
  const [value, setValue] = useState(displayName ?? "");
  const changed = value.trim() !== (displayName ?? "").trim();
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty: changed, onDiscard: onCancel });
  const requestClose = () => {
    if (saving) return;
    requestDiscard();
  };
  const submit = () => {
    if (saving) return;
    if (!changed) {
      onCancel();
      return;
    }
    onSave(value.trim());
  };
  return (
    <Dialog
      open
      onClose={requestClose}
      busy={saving}
      closeOnBackdrop={false}
      title={t("usersPage.rename.title", { name: username })}
      description={t("usersPage.rename.desc")}
      footer={<>
        <ActionButton variant="secondary" onClick={requestClose} disabled={saving}>
          {t("usersPage.action.cancel")}
        </ActionButton>
        <ActionButton variant="primary" type="submit" form="user-display-name-form" loading={saving}>
          {t("common.saveChanges")}
        </ActionButton>
      </>}
    >
      <form
        id="user-display-name-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <FormField label={t("usersPage.form.displayName")} htmlFor="user-display-name" hint={t("usersPage.rename.hint", { max: USER_DISPLAY_NAME_MAX })}>
          <input
            id="user-display-name"
            value={value}
            maxLength={USER_DISPLAY_NAME_MAX}
            autoFocus
            placeholder={`@${username}`}
            onChange={(event) => setValue(event.target.value)}
            data-input className={UI_INPUT}
          />
        </FormField>
      </form>
      {error ? <Notice tone="danger" compact className="mt-3">{error}</Notice> : null}
      {discardDialog}
    </Dialog>
  );
}
