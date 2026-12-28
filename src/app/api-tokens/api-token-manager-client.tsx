"use client";
import { EmptyState, ListPanel, ListRow, PageHeader, StatCard, StatGrid, SurfacePanel } from "@/components/page-shell";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { TokenStatus } from "@/lib/api-token/service";
import { effectiveTokenApprovalMode } from "@/lib/auth/api-token-scopes";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";
import { replaceBrowserUrl } from "@/lib/browser-history";
import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { StatusBadge } from "@/components/status-badge";
import { Badge, InlineLoading, Notice } from "@/components/ui-primitives";
import { Plus } from "@/components/icons";
import { UI_INPUT, type Tone } from "@/lib/ui/classes";
import { copyText } from "@/lib/ui/clipboard";
import { useSessionGate } from "@/lib/auth/session-context";
import { ApiTokenCreateForm } from "./api-token-create-form";
import { isAgentToken, McpSetup } from "./mcp-token-setup";

export type SafeApiToken = {
  id: string;
  name: string;
  tokenPrefix: string;
  tokenSuffix: string;
  scopes: string[];
  approvalMode: ApprovalPolicyMode;
  expiresAt: Date | string | null;
  lastUsedAt: Date | string | null;
  revokedAt: Date | string | null;
  createdAt: Date | string;
  teamId: string | null;
  team: { name: string; slug: string } | null;
};

type TokenPage = { tokens: SafeApiToken[]; total: number; nextCursor: string | null; totalTokens: number; activeTokens: number };
type TokenQuery = { status: TokenStatus; cursors: string[] };

type Props = {
  /** Page header; rendered here so the create command sits in its actions. */
  header?: { eyebrow?: string; title: string; description?: string };
  initialPage: TokenPage;
  pageSize: number;
  allowedScopes: readonly string[];
  canSkipApproval?: boolean;
  currentCustomerName: string | null;
  /** The hub's public origin, for the MCP endpoint an agent connects to (see WebDavSetupPanel). */
  publicOrigin?: { origin: string; source: "configured" | "request" };
};

type Translate = (k: string, vars?: Record<string, string | number>) => string;

function tokenStatus(t: Translate, token: SafeApiToken) {
  if (token.revokedAt) return { label: t("apiTokensPage.status.revoked"), tone: "danger" as Tone };
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
    return { label: t("apiTokensPage.status.expired"), tone: "warning" as Tone };
  }
  if (!token.team) return { label: t("apiTokensPage.status.unbound"), tone: "warning" as Tone };
  return { label: t("apiTokensPage.status.active"), tone: "success" as Tone };
}

/**
 * How to use the token just made: a request with a placeholder where the token goes, so copying the example
 * never puts the secret anywhere it was not meant to go, and the way to the API reference.
 */
function TokenUsageExample({ scopes, allowed }: { scopes: string[]; allowed: readonly string[] }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const paths = [
    ["health:read", "/api/health"], ["image:read", "/api/images/list"],
    ["storage:read", "/api/storage/nodes"], ["server:read", "/api/system/uptime/all"],
  ] as const;
  const path = paths.find(([scope]) => scopes.includes(scope) || (scopes.includes("read") && allowed.includes(scope)))?.[1];
  if (!path) {
    return <ButtonLink href="/api-docs" size="sm" variant="secondary">{t("apiTokensPage.example.docs")}</ButtonLink>;
  }
  const example = `curl -H "Authorization: Bearer <TOKEN>" ${origin}${path}`;
  return (
    <div className="mt-5 border-t border-[var(--border-subtle)] pt-4">
      <h3 className="ui-title-group">{t("apiTokensPage.example.title")}</h3>
      <p className="mt-1 text-sm text-[var(--text-secondary)]">{t("apiTokensPage.example.hint")}</p>
      <pre data-inset="" className="mt-3 overflow-x-auto p-3 font-mono text-xs text-[var(--text-primary)]"><code>{example}</code></pre>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ActionButton size="sm" variant="secondary" onClick={async () => setCopied((await copyText(example)) ? "copied" : "failed")}>
          {t("apiTokensPage.example.copy")}
        </ActionButton>
        <ButtonLink href="/api-docs" size="sm" variant="secondary">{t("apiTokensPage.example.docs")}</ButtonLink>
        {copied ? (
          <span role="status" className={`text-xs ${copied === "copied" ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
            {t(copied === "copied" ? "apiTokensPage.plaintext.copied" : "apiTokensPage.example.copyFailed")}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function useTokenCreation(refresh: () => void) {
  const [creating, setCreating] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  const [createdPlaintext, setCreatedPlaintext] = useState<string | null>(null);
  const [createdScopes, setCreatedScopes] = useState<string[]>([]);
  // The plaintext is shown once: whether the copy worked has to be said.
  const { copy, clear, feedback } = useCopyFeedback();
  const dismissToken = () => {
    setCreatedPlaintext(null);
    clear();
  };

  const closeForm = useCallback(() => setCreating(false), []);
  const openForm = !creating ? () => {
    setCreating(true);
    // A new token replaces the plaintext of the previous one.
    dismissToken();
  } : undefined;

  useEffect(() => {
    if (creating) panelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [creating]);

  // `/api-tokens?create=1` (the command palette's "Create an API token") opens the form, also on a page already
  // open; the parameter then leaves the address, so that a reload or Back does not open it again.
  const searchParams = useSearchParams();
  const wantsCreate = searchParams?.get("create") === "1";
  useEffect(() => {
    if (!wantsCreate) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("create");
    replaceBrowserUrl(`${url.pathname}${url.search}${url.hash}`);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address asked for the form: open it
    setCreating(true);
  }, [wantsCreate]);

  const handleCreated = useCallback((plaintext: string, close: boolean, scopes: string[]) => {
    refresh();
    setCreatedScopes(scopes);
    setCreatedPlaintext(plaintext);
    clear();
    if (close) setCreating(false);
  }, [refresh, clear]);

  return { creating, panelRef, createdPlaintext, dismissToken, createdScopes,
    copyToken: copy, copyOutcome: feedback?.outcome, closeForm, openForm, handleCreated,
  };
}

export function ApiTokenManagerClient({ header, initialPage, pageSize, allowedScopes, canSkipApproval = false, currentCustomerName, publicOrigin }: Props) {
  const { t, locale } = useI18n();
  const approvalGrants = { canExecute: allowedScopes.includes("command:execute"), canSkipApproval };
  const canReadTasks = useSessionGate().permissions.includes("task:read");
  const [query, setQuery] = useState<TokenQuery>({ status: "all", cursors: [] });
  const { status, cursors } = query;
  // The server rendered the first page of every token. A filter or a page change reads its own page: the read for
  // it supersedes any earlier one, whose late answer never lands.
  const tokens = useApiResource({
    key: JSON.stringify(query),
    initialData: initialPage,
    keepPreviousData: true,
    fetcher: (signal) => {
      const cursor = cursors.at(-1);
      const params = { status, pageSize: String(pageSize), ...(cursor ? { cursor } : {}) };
      return api.get<TokenPage>("/api/api-tokens", { params, signal });
    },
    errorFallback: t("apiTokensPage.list.failed"),
  });
  const page = tokens.data ?? initialPage;
  const { loading, reload } = tokens;
  // Mutations can move rows across both filters and cursor boundaries: the filter's first page is read again.
  const refresh = useCallback(() => {
    if (cursors.length) setQuery({ status, cursors: [] });
    else void reload();
  }, [cursors.length, status, reload, setQuery]);

  const { creating, panelRef, createdPlaintext, dismissToken, createdScopes,
    copyToken, copyOutcome, closeForm, openForm, handleCreated,
  } = useTokenCreation(refresh);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  // A refused revoke is explained in its dialog: on the page it was covered by the dialog.
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [tokenPendingRevoke, setTokenPendingRevoke] = useState<SafeApiToken | null>(null);


  const revokeToken = async (token: SafeApiToken) => {
    setRevokingId(token.id);
    setRevokeError(null);
    try {
      await api.delete(`/api/api-tokens?id=${encodeURIComponent(token.id)}`);
      refresh();
      setTokenPendingRevoke(null);
    } catch (err) {
      setRevokeError(getErrorMessage(err, t("apiTokensPage.revoke.failed")));
    } finally {
      setRevokingId(null);
    }
  };

  const listReady = !loading && !tokens.error;
  let empty;
  if (loading) {
    empty = <InlineLoading label={t("common.loading")} className="p-4" />;
  } else if (tokens.error) {
    empty = (
      <Notice tone="danger" compact>
        {tokens.error}
        <ActionButton size="sm" variant="secondary" onClick={() => void reload()}>{t("common.retry")}</ActionButton>
      </Notice>
    );
  } else if (page.tokens.length === 0) {
    const emptyInventory = status === "all" && page.totalTokens === 0;
    empty = emptyInventory ? (
      <EmptyState title={t("apiTokensPage.list.emptyTitle")} text={t("apiTokensPage.list.emptyHint")}
        action={openForm && <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={openForm}>
          {t("apiTokensPage.create.heading")}
        </ActionButton>} />
    ) : <EmptyState title={t(cursors.length ? "apiTokensPage.list.emptyPage" : "apiTokensPage.list.noMatches")} />;
  }

  return (
    <div className="space-y-6">
      {header ? (
        <PageHeader eyebrow={header.eyebrow} title={header.title} description={header.description} className="">
          {openForm ? (
            <ActionButton icon={<Plus size={16} aria-hidden />} onClick={openForm}>
              {t("apiTokensPage.create.heading")}
            </ActionButton>
          ) : null}
        </PageHeader>
      ) : null}

      {/* Said before the form is opened; the open form says it beside its button. */}
      {currentCustomerName || creating ? null : (
        <Notice tone="warning" title={t("apiTokensPage.customer.noneTitle")}>{t("apiTokensPage.customer.none")}</Notice>
      )}

      {createdPlaintext && (
        // A neutral card: what has to be done now is the warning notice inside it, not a tinted box.
        <section data-card className="border-[var(--warning-border)] p-5">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
            <div className="min-w-0">
              <h2 className="ui-title-section">{t("apiTokensPage.plaintext.heading")}</h2>
              <Notice tone="warning" compact className="mt-2">{t("apiTokensPage.plaintext.copyHint")}</Notice>
            </div>
            <div className="flex flex-wrap gap-2">
              <ActionButton variant="outline" onClick={() => void copyToken(createdPlaintext)}>
                {t("apiTokensPage.plaintext.copy")}
              </ActionButton>
              <ActionButton variant="secondary" onClick={dismissToken}>
                {t("apiTokensPage.plaintext.dismiss")}
              </ActionButton>
            </div>
          </div>
          <code data-inset="" className="mt-4 block overflow-x-auto p-3 font-mono text-xs text-[var(--text-primary)]">{createdPlaintext}</code>
          {copyOutcome ? (
            <p role="status" className={`mt-2 text-xs ${copyOutcome === "copied" ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
              {t(copyOutcome === "copied" ? "apiTokensPage.plaintext.copied" : "apiTokensPage.plaintext.copyFailed")}
            </p>
          ) : null}
          <TokenUsageExample scopes={createdScopes} allowed={allowedScopes} />
          <McpSetup key={createdScopes.join()} initiallyOpen={isAgentToken(createdScopes)}
            origin={publicOrigin?.origin ?? ""} originSource={publicOrigin?.source ?? "request"} />
        </section>
      )}

      {creating ? (
        <div ref={panelRef} className="scroll-mt-24">
          <SurfacePanel title={t("apiTokensPage.create.heading")} description={t("apiTokensPage.create.note")}>
            <ApiTokenCreateForm
              allowedScopes={allowedScopes}
              canSkipApproval={canSkipApproval}
              currentCustomerName={currentCustomerName}
              onCreated={handleCreated}
              onClose={closeForm}
            />
          </SurfacePanel>
        </div>
      ) : null}

      <StatGrid cols={3}>
        <StatCard label={t("apiTokensPage.stat.total")} value={page.totalTokens} />
        <StatCard label={t("apiTokensPage.stat.active")} value={page.activeTokens} accentColor="success" />
        <StatCard label={t("apiTokensPage.stat.scopes")} value={allowedScopes.length} accentColor="accent" />
      </StatGrid>

      <ListPanel
        title={t("apiTokensPage.list.heading")}
        count={listReady ? page.total : undefined}
        actions={<select className={UI_INPUT} aria-label={t("apiTokensPage.filter.status")} value={status}
          onChange={event => setQuery({ status: event.target.value as TokenStatus, cursors: [] })}>
          <option value="all">{t("apiTokensPage.filter.all")}</option>
          {(["active", "unbound", "expired", "revoked"] as const).map(value =>
            <option key={value} value={value}>{t(`apiTokensPage.status.${value}`)}</option>)}
        </select>}
        description={t("apiTokensPage.list.note")}
        empty={empty}
      >
        {listReady && page.tokens.map((token) => {
          const status = tokenStatus(t, token);
          const mode = effectiveTokenApprovalMode(token, approvalGrants);
          return (
            <ListRow key={token.id} className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="ui-title-group">{token.name}</h3>
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                  {token.scopes.includes("command:create") || token.scopes.includes("command:execute") ? (
                    <Badge>{t("apiTokensPage.approval.current", { mode: t(`apiTokensPage.approval.${mode}`) })}</Badge>
                  ) : null}
                  <span className="text-xs text-[var(--text-muted)]">{t("apiTokensPage.customer.bound", { name: token.team?.name ?? "—" })}</span>
                </div>
                <p className="mt-2 font-mono text-xs text-[var(--text-secondary)]">{token.tokenPrefix}…{token.tokenSuffix}</p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {token.scopes.map((scope) => <Badge className="font-mono" key={scope}>{scope}</Badge>)}
                </div>
                <dl className="mt-3 grid gap-2 text-xs text-[var(--text-muted)] sm:grid-cols-3">
                  <div><dt className="text-[var(--text-muted)]">{t("apiTokensPage.list.createdAt")}</dt><dd>{formatDateTime(token.createdAt, locale)}</dd></div>
                  <div><dt className="text-[var(--text-muted)]">{t("apiTokensPage.list.expiresAt")}</dt><dd>{formatDateTime(token.expiresAt, locale)}</dd></div>
                  <div><dt className="text-[var(--text-muted)]">{t("apiTokensPage.list.lastUsedAt")}</dt><dd>{formatDateTime(token.lastUsedAt, locale)}</dd></div>
                </dl>
                {/* The task centre finds what came through a token by its name. */}
                {token.lastUsedAt && canReadTasks ? <ButtonLink className="mt-3" size="xs" variant="secondary"
                  href={`/operation-tasks?${new URLSearchParams({ source: "api", q: token.name })}`}>{t("apiTokensPage.list.tasks")}</ButtonLink> : null}
              </div>
              {!token.revokedAt && (
                <ActionButton variant="danger" aria-label={t("apiTokensPage.revoke.aria", { name: token.name })} disabled={revokingId === token.id} onClick={() => { setRevokeError(null); setTokenPendingRevoke(token); }}>
                  {revokingId === token.id ? t("apiTokensPage.revoke.revoking") : t("apiTokensPage.revoke.button")}
                </ActionButton>
              )}
            </ListRow>
          );
        })}
      </ListPanel>
      {listReady && (page.nextCursor || cursors.length > 0) && (
        <nav aria-label={t("common.pagination.label")} className="flex gap-2">
          <ActionButton variant="secondary" disabled={!cursors.length}
            onClick={() => setQuery({ status, cursors: cursors.slice(0, -1) })}>{t("common.pagination.previous")}</ActionButton>
          <ActionButton variant="secondary" disabled={!page.nextCursor}
            onClick={() => page.nextCursor && setQuery({ status, cursors: [...cursors, page.nextCursor] })}>{t("common.pagination.next")}</ActionButton>
        </nav>
      )}
      <ConfirmDialog
        open={tokenPendingRevoke !== null}
        title={t("apiTokensPage.revoke.confirmTitle")}
        description={tokenPendingRevoke ? t("apiTokensPage.revoke.confirmBody", { name: tokenPendingRevoke.name }) : ""}
        cancelLabel={t("apiTokensPage.revoke.cancel")}
        confirmLabel={t("apiTokensPage.revoke.confirm")}
        busy={tokenPendingRevoke !== null && revokingId === tokenPendingRevoke.id}
        error={revokeError}
        onCancel={() => { setTokenPendingRevoke(null); setRevokeError(null); }}
        onConfirm={() => tokenPendingRevoke && revokeToken(tokenPendingRevoke)}
      />
    </div>
  );
}
