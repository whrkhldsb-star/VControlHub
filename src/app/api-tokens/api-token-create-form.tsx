"use client";

import { useEffect, useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { CheckboxField, FormField, FormGrid, Notice } from "@/components/ui-primitives";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { APP_TIME_ZONE, zonedDateTimeToIso } from "@/lib/datetime/time-zone";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { McpScopeChoice } from "./mcp-token-setup";

type Translate = (k: string, vars?: Record<string, string | number>) => string;
const scopeLabel = (t: Translate, scope: string) => labelOr(t, `apiTokensPage.scope.${scope}`, scope);

/**
 * The fields of a new token; its panel (title, card) is the page's. A refusal is said here; a created token closes
 * the form and its plaintext is shown once, above it.
 */
export function ApiTokenCreateForm({ allowedScopes, currentCustomerName, onCreated, onClose }: {
  allowedScopes: readonly string[];
  currentCustomerName: string | null;
  /** `close` is false when the fields were changed while the token was being created: a next one is being written. */
  onCreated: (plaintext: string, close: boolean, scopes: string[]) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>(["read"]);
  const [expiresAt, setExpiresAt] = useState("");
  // What the fields hold now, read when the request answers (they stay editable while it runs).
  const latest = useRef({ name, expiresAt, scopes: selectedScopes });
  useEffect(() => {
    latest.current = { name, expiresAt, scopes: selectedScopes };
  }, [name, expiresAt, selectedScopes]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = name !== "" || expiresAt !== "" || selectedScopes.join() !== "read";
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) => {
      if (prev.includes(scope)) return prev.filter(item => item !== scope);
      if (scope === "read") return ["read", ...prev.filter(item => !item.endsWith(":read"))];
      if (scope.endsWith(":read")) return [...prev.filter(item => item !== "read"), scope];
      return [...prev, scope];
    });
  };

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !currentCustomerName || !selectedScopes.length) return;
    const submitted = { name, expiresAt, scopes: selectedScopes.join() };
    setSubmitting(true);
    setError(null);
    try {
      const data = await api.post<{ token: string }>("/api/api-tokens", { name, scopes: selectedScopes, expiresAt: expiresAt ? zonedDateTimeToIso(expiresAt) : null });
      const now = latest.current;
      onCreated(data.token, now.name === submitted.name && now.expiresAt === submitted.expiresAt && now.scopes.join() === submitted.scopes, selectedScopes);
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

      <div className="space-y-2">
        <div className="ui-label">{t("apiTokensPage.create.scopesLabel")}</div>
        <McpScopeChoice allowedScopes={allowedScopes} selectedScopes={selectedScopes} onChange={setSelectedScopes} />
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {allowedScopes.map((scope) => (
            <CheckboxField key={scope} aria-label={scope} checked={selectedScopes.includes(scope)} onChange={() => toggleScope(scope)} label={<span className="font-mono text-xs">{scope}</span>} hint={scopeLabel(t, scope)} className={`rounded-xl border px-3 py-2 transition ${selectedScopes.includes(scope) ? "border-[var(--accent-border)] bg-[var(--accent-bg)]" : "border-[var(--border)] bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover)]"}`} />
          ))}
        </div>
      </div>

      <p role="status" className="text-sm text-[var(--text-secondary)]">
        {selectedScopes.length
          ? t("apiTokensPage.create.effective", {
              scopes: new Intl.ListFormat(locale).format(selectedScopes.map(scope => scopeLabel(t, scope))),
            })
          : t("apiTokensPage.create.chooseScope")}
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
