"use client";

import { useState, useSyncExternalStore } from "react";
import { ActionButton } from "@/components/action-button";
import { CheckboxField, Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";

/** What the "AI operations (MCP)" choice grants: reading servers, command results and tasks, and filing commands. */
export const MCP_SCOPES: readonly string[] = ["server:read", "command:read", "command:create", "task:read"];
const EXECUTE_SCOPE = "command:execute";
/** Scopes made for agents: a token holding one is shown how to connect an agent with it. */
const AGENT_SCOPES = new Set(["command:read", "command:create", EXECUTE_SCOPE, "task:read"]);

export function isAgentToken(scopes: readonly string[]): boolean {
  return scopes.some((scope) => AGENT_SCOPES.has(scope));
}

/**
 * The scopes an outside AI agent needs, as one choice, with the separate opt-in that lets it run commands without
 * waiting for a person. Offered only when the account may grant every one of them.
 */
export function McpScopeChoice({ allowedScopes, selectedScopes, onChange }: {
  allowedScopes: readonly string[];
  selectedScopes: string[];
  onChange: (scopes: string[]) => void;
}) {
  const { t } = useI18n();
  if (!MCP_SCOPES.every((scope) => allowedScopes.includes(scope))) return null;
  const chosen = MCP_SCOPES.every((scope) => selectedScopes.includes(scope));
  const executes = selectedScopes.includes(EXECUTE_SCOPE);
  const toggleChoice = () => onChange(chosen
    ? selectedScopes.filter((scope) => !MCP_SCOPES.includes(scope) && scope !== EXECUTE_SCOPE)
    // `read` covers every read scope and cannot be combined with one: the choice names its own.
    : [...new Set([...selectedScopes.filter((scope) => scope !== "read"), ...MCP_SCOPES])]);
  const toggleExecute = () => onChange(executes ? selectedScopes.filter((scope) => scope !== EXECUTE_SCOPE) : [...selectedScopes, EXECUTE_SCOPE]);
  return (
    <div className="space-y-2">
      <CheckboxField variant="tile" checked={chosen} onChange={toggleChoice} label={t("apiTokensPage.mcp.choice")} hint={t("apiTokensPage.mcp.choiceHint")} />
      {chosen && allowedScopes.includes(EXECUTE_SCOPE) ? (
        <CheckboxField variant="tile" className="sm:ml-7" checked={executes} onChange={toggleExecute}
          label={t("apiTokensPage.mcp.execute")} hint={t("apiTokensPage.mcp.executeHint")} />
      ) : null}
    </div>
  );
}

function CopyBlock({ label, copyLabel, text }: { label: string; copyLabel: string; text: string }) {
  const { t } = useI18n();
  const [outcome, setOutcome] = useState<"copied" | "failed" | null>(null);
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium text-[var(--text-primary)]">{label}</div>
      <pre data-inset="" className="overflow-x-auto p-3 font-mono text-xs text-[var(--text-primary)]"><code>{text}</code></pre>
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton size="sm" variant="secondary" onClick={async () => setOutcome((await copyText(text)) ? "copied" : "failed")}>{copyLabel}</ActionButton>
        {outcome ? (
          <span role="status" className={`text-xs ${outcome === "copied" ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
            {t(outcome === "copied" ? "apiTokensPage.plaintext.copied" : "apiTokensPage.example.copyFailed")}
          </span>
        ) : null}
      </div>
    </div>
  );
}

const subscribeToNothing = () => () => undefined;

/**
 * How to connect an agent with the token just made: the endpoint and ready setups for Claude Code and for clients
 * configured with JSON. Like the request example, they carry a placeholder where the token goes, so copying one never
 * puts the secret anywhere it was not meant to go.
 */
export function McpSetup({ origin, originSource, initiallyOpen }: {
  origin: string;
  originSource: "configured" | "request";
  initiallyOpen: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(initiallyOpen);
  // Without a configured public URL, the address this page was opened at is the one known to work.
  const browserOrigin = useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => origin);
  if (!open) {
    return <ActionButton className="mt-3" size="sm" variant="secondary" onClick={() => setOpen(true)}>
      {t("apiTokensPage.mcp.setupTitle")}
    </ActionButton>;
  }
  const endpoint = `${originSource === "configured" ? origin : browserOrigin || origin}/api/mcp`;
  const claude = `claude mcp add --transport http vcontrolhub ${endpoint} --header "Authorization: Bearer <TOKEN>"`;
  const json = JSON.stringify({ mcpServers: { vcontrolhub: { type: "http", url: endpoint, headers: { Authorization: "Bearer <TOKEN>" } } } }, null, 2);
  return (
    <section aria-labelledby="mcp-setup-title" className="mt-5 space-y-4 border-t border-[var(--border-subtle)] pt-4">
      <div>
        <h3 id="mcp-setup-title" className="ui-title-group">{t("apiTokensPage.mcp.setupTitle")}</h3>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">{t("apiTokensPage.mcp.setupHint")}</p>
      </div>
      {endpoint.startsWith("http://") ? <Notice tone="warning" compact>{t("apiTokensPage.mcp.insecure")}</Notice> : null}
      <CopyBlock label={t("apiTokensPage.mcp.endpoint")} copyLabel={t("apiTokensPage.mcp.copyEndpoint")} text={endpoint} />
      <CopyBlock label={t("apiTokensPage.mcp.claude", { client: "Claude Code" })} copyLabel={t("apiTokensPage.mcp.copyClaude")} text={claude} />
      <CopyBlock label={t("apiTokensPage.mcp.json")} copyLabel={t("apiTokensPage.mcp.copyJson")} text={json} />
      <div className="space-y-2">
        <p className="text-sm text-[var(--text-secondary)]">{t("apiTokensPage.mcp.tools")}</p>
        <pre data-inset="" className="overflow-x-auto p-3 text-xs text-[var(--text-primary)]"><code>
          {JSON.stringify({ action: "list", input: { search: "servers" } }, null, 2)}
        </code></pre>
      </div>
      <p className="text-xs text-[var(--text-muted)]">{t("apiTokensPage.mcp.revokeHint")}</p>
    </section>
  );
}
