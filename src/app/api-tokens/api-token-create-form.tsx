"use client";

import { useEffect, useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { CheckboxField, FormField, FormGrid, Notice } from "@/components/ui-primitives";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { groupPermissionsByDomain, permissionLabelKey } from "@/lib/auth/permission-labels";
import { APP_TIME_ZONE, zonedDateTimeToIso } from "@/lib/datetime/time-zone";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { knownLabel, type TFn } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";
import { UI_INPUT } from "@/lib/ui/classes";
import { McpScopeChoice } from "./mcp-token-setup";

const scopeLabel = (t: TFn, scope: string) =>
  knownLabel(t, `apiTokensPage.scope.${scope}`) ?? t(permissionLabelKey(scope));

function toggleScope(scopes: string[], scope: string) {
  if (scopes.includes(scope)) return scopes.filter(item => item !== scope);
  if (scope === "read") return ["read", ...scopes.filter(item => !item.endsWith(":read"))];
  if (scope.endsWith(":read")) return [...scopes.filter(item => item !== "read"), scope];
  return [...scopes, scope];
}

function TokenScopes({ allowedScopes, selectedScopes, onChange }: {
  allowedScopes: readonly string[];
  selectedScopes: string[];
  onChange: (scopes: string[]) => void;
}) {
  const { t } = useI18n();
  const individual = allowedScopes.filter(scope => scope !== "read");
  const checkbox = (scope: string) => (
    <CheckboxField key={scope} aria-label={scope} checked={selectedScopes.includes(scope)}
      onChange={() => onChange(toggleScope(selectedScopes, scope))}
      label={scopeLabel(t, scope)} hint={<span className="font-mono">{scope}</span>} />
  );
  return (
    <fieldset className="min-w-0 space-y-3">
      <legend className="ui-label flex w-full flex-wrap items-center justify-between gap-2">
        {t("apiTokensPage.create.scopesLabel")}
        <span className="flex gap-2">
          <ActionButton type="button" size="xs" variant="secondary"
            onClick={() => onChange(individual.length ? individual : [...allowedScopes])}>
            {t("apiTokensPage.create.selectAll")}
          </ActionButton>
          <ActionButton type="button" size="xs" variant="ghost" disabled={!selectedScopes.length} onClick={() => onChange([])}>
            {t("apiTokensPage.create.clear")}
          </ActionButton>
        </span>
      </legend>
      <McpScopeChoice allowedScopes={allowedScopes} selectedScopes={selectedScopes} onChange={onChange} />
      {allowedScopes.includes("read") ? checkbox("read") : null}
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {groupPermissionsByDomain(individual).map(group => (
          <fieldset key={group.domain} className="min-w-0 space-y-2">
            <legend className="ui-label">{t(group.labelKey)}</legend>
            {group.permissions.map(checkbox)}
          </fieldset>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * The fields of a new token; its panel (title, card) is the page's. A refusal is said here; a created token closes
 * the form and its plaintext is shown once, above it.
 */
export function ApiTokenCreateForm({ allowedScopes, canSkipApproval, currentCustomerName, onCreated, onClose }: {
  allowedScopes: readonly string[];
  canSkipApproval: boolean;
  currentCustomerName: string | null;
  /** `close` is false when the fields were changed while the token was being created: a next one is being written. */
  onCreated: (plaintext: string, close: boolean, scopes: string[]) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["read"]);
  const [approvalMode, setApprovalMode] = useState<ApprovalPolicyMode>("high_risk");
  const executes = selectedScopes.includes("command:execute");
  const hasCommands = executes || selectedScopes.includes("command:create");
  const mode = executes ? approvalMode : "always";
  const [expiresAt, setExpiresAt] = useState("");
  // What the fields hold now, read when the request answers (they stay editable while it runs).
  const draft = JSON.stringify({ name, expiresAt, scopes: selectedScopes, approvalMode });
  const latest = useRef(draft);
  useEffect(() => {
    latest.current = draft;
  }, [draft]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = name !== "" || expiresAt !== "" || selectedScopes.join() !== "read" || approvalMode !== "high_risk";
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });

  const changeScopes = (scopes: string[]) => {
    setSelectedScopes(scopes);
    if (!scopes.includes("command:execute")) setApprovalMode("high_risk");
  };

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !currentCustomerName || !selectedScopes.length) return;
    setSubmitting(true);
    setError(null);
    try {
      const data = await api.post<{ token: string }>("/api/api-tokens", {
        name, scopes: selectedScopes, expiresAt: expiresAt ? zonedDateTimeToIso(expiresAt) : null,
        ...(hasCommands && { approvalMode: mode }),
      });
      onCreated(data.token, latest.current === draft, selectedScopes);
    } catch (err) {
      setError(getErrorMessage(err, t("apiTokensPage.create.failed")));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={createToken} className="grid gap-4">
      {error ? <Notice tone="danger" compact>{error}</Notice> : null}
      <div className="space-y-1 text-sm">
        <p className="text-[var(--text-muted)]">{t("apiTokensPage.hint")}</p>
        {currentCustomerName ? (
          <p className="text-[var(--text-secondary)]">{t("apiTokensPage.customer.active", { name: currentCustomerName })}</p>
        ) : null}
      </div>
      {/* Why the button below cannot be pressed, beside it: the page scrolls to the form, past the notice at its top. */}
      {currentCustomerName ? null : (
        <Notice tone="warning" compact title={t("apiTokensPage.customer.noneTitle")}>{t("apiTokensPage.customer.none")}</Notice>
      )}
      <FormGrid>
        <FormField label={t("apiTokensPage.create.nameLabel")} htmlFor="api-token-name">
          <input id="api-token-name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} placeholder={t("apiTokensPage.create.namePlaceholder")} className={UI_INPUT} />
        </FormField>
        <FormField label={t("apiTokensPage.create.expiresLabel")} htmlFor="api-token-expires" hint={t("common.inTimeZone", { zone: APP_TIME_ZONE })}>
          <input id="api-token-expires" type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} className={UI_INPUT} />
        </FormField>
      </FormGrid>

      <TokenScopes allowedScopes={allowedScopes} selectedScopes={selectedScopes} onChange={changeScopes} />
      {selectedScopes.includes("docker:manage") ? <Notice compact>{t("apiTokensPage.approval.docker")}</Notice> : null}
      {hasCommands ? (
        <FormField label={t("apiTokensPage.approval.label")} htmlFor="api-token-approval"
          hint={executes ? t(`apiTokensPage.approval.hint.${mode}`) : t("apiTokensPage.approval.requiresExecute")}>
          <select id="api-token-approval" disabled={!executes} value={mode} className={UI_INPUT}
            onChange={event => setApprovalMode(event.target.value as ApprovalPolicyMode)}>
            <option value="always">{t("apiTokensPage.approval.always")}</option>
            <option value="high_risk">{t("apiTokensPage.approval.high_risk")}</option>
            {canSkipApproval ? <option value="never">{t("apiTokensPage.approval.never")}</option> : null}
          </select>
        </FormField>
      ) : null}

      <p role="status" className="text-sm text-[var(--text-secondary)]">
        {selectedScopes.length > 8 ? t("apiTokensPage.create.count", { count: selectedScopes.length })
          : selectedScopes.length ? t("apiTokensPage.create.effective", {
            scopes: new Intl.ListFormat(locale).format(selectedScopes.map(scope => scopeLabel(t, scope))),
          }) : t("apiTokensPage.create.chooseScope")}
      </p>
      <div className="flex flex-wrap gap-3">
        <ActionButton variant="primary" type="submit" disabled={submitting || !currentCustomerName || !selectedScopes.length}>
          {submitting ? t("apiTokensPage.create.submitting") : t("apiTokensPage.create.submit")}
        </ActionButton>
        <ActionButton variant="secondary" type="button" disabled={submitting} onClick={requestDiscard}>
          {t("common.cancel")}
        </ActionButton>
      </div>
      {discardDialog}
    </form>
  );
}
