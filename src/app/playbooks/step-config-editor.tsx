"use client";

import { useId, useRef } from "react";
import { EditorSnippetPicker, homogeneousTargetOs } from "@/components/snippet-picker";
import { WindowsCommandHint } from "@/components/windows-command-hint";
import { UserDirectoryField } from "@/components/user-directory-field";
import { useI18n } from "@/lib/i18n/use-locale";
import { fieldInputClass, monoFieldInputClass, parseStepVariables, parseWebhookHeaders } from "./playbook-types";
import type { SerializedStep, ServerOption } from "./playbook-types";

type StepConfigProps = {
  step: SerializedStep;
  servers: ServerOption[];
  onConfigChange: (patch: Record<string, unknown>) => void;
};

function RunCommandFields({ step, servers, onConfigChange, fieldId }: StepConfigProps & { fieldId: string }) {
  const { t } = useI18n();
  const editor = useRef<HTMLTextAreaElement>(null);
  const cfg = step.config;
  const selected = Array.isArray(cfg.serverIds)
    ? (cfg.serverIds as string[]).filter((id) => typeof id === "string" && id.length > 0)
    : [];
  const os = homogeneousTargetOs(servers.filter(s => selected.includes(s.id)), selected.length);
  const enabledServers = servers.filter((s) => s.enabled);
  const toggleServer = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onConfigChange({ serverIds: [...next] });
  };
  const selectAllEnabled = () => {
    if (enabledServers.length === 0) return;
    if (selected.length === enabledServers.length) {
      onConfigChange({ serverIds: [] });
    } else {
      onConfigChange({ serverIds: enabledServers.map((s) => s.id) });
    }
  };
  return (
    <div className="space-y-2">
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-command`} className="ui-label">
          {t("playbooksPage.step.commandLabel")}
        </label>
        <textarea
          id={`${fieldId}-command`}
          ref={editor}
          value={String(cfg.command ?? "")}
          onChange={(e) => onConfigChange({ command: e.target.value })}
          rows={2}
          placeholder="docker compose up -d"
          className={`${monoFieldInputClass} resize-y`}
          required
        />
        <EditorSnippetPicker osHint={os} mode="immediate" editor={editor} onChange={command => onConfigChange({ command })} />
        <WindowsCommandHint os={os} value={String(cfg.command ?? "")} onChange={command => onConfigChange({ command })} />
        <label htmlFor={`${fieldId}-variables`} className="ui-label">{t("playbooksPage.step.variables")}</label>
        <textarea
          id={`${fieldId}-variables`}
          defaultValue={cfg.variables ? JSON.stringify(cfg.variables, null, 2) : ""}
          placeholder={'{"version":"1.0"}'}
          className={`${monoFieldInputClass} resize-y`}
          rows={2}
          spellCheck={false}
          onChange={event => {
            const field = event.currentTarget;
            const variables = parseStepVariables(field.value);
            field.setCustomValidity(variables === null ? t("playbooksPage.step.variablesInvalid") : "");
            if (variables !== null) onConfigChange({ variables });
          }}
        />
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span id={`${fieldId}-servers-label`} className="text-xs text-[var(--text-secondary)]">
            {t("playbooksPage.step.serversLabel")}
          </span>
          {enabledServers.length > 0 && (
            <button
              type="button"
              onClick={selectAllEnabled}
              className="text-xs text-[var(--color-action-text)] hover:underline"
            >
              {selected.length === enabledServers.length
                ? t("playbooksPage.step.deselectAllServers")
                : t("playbooksPage.step.selectAllEnabledServers")}
            </button>
          )}
        </div>
        {servers.length === 0 ? (
          <p role="alert" className="text-xs text-[var(--danger)]">
            {t("playbooksPage.step.noServers")}
          </p>
        ) : (
          <div
            role="group"
            aria-labelledby={`${fieldId}-servers-label`}
           data-card className="max-h-40 space-y-1 overflow-y-auto p-2"
          >
            {servers.map((server) => {
              const checked = selected.includes(server.id);
              return (
                <label
                  key={server.id}
                  className={`flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs transition hover:bg-[var(--surface-hover)] ${
                    !server.enabled ? "opacity-50" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!server.enabled && !checked}
                    onChange={() => toggleServer(server.id)}
                    className="accent-[var(--color-action)]"
                  />
                  <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
                    {server.name}{" "}
                    <span className="text-[var(--text-muted)]">({server.host})</span>
                  </span>
                  {/* The space keeps the mark a word of its own when read out ("web-1 (10.0.0.1) Disabled"). */}
                  {!server.enabled && " "}
                  {!server.enabled && (
                    <span className="shrink-0 text-xs text-[var(--text-muted)]">
                      {t("playbooksPage.step.serverDisabled")}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}
        {selected.length === 0 && servers.length > 0 && (
          <p className="text-xs text-[var(--warning)]">{t("playbooksPage.step.serversRequired")}</p>
        )}
        <p className="text-xs text-[var(--text-muted)]">{t("playbooksPage.createForm.runCommandHint")}</p>
      </div>
    </div>
  );
}

export function StepConfigEditor(props: StepConfigProps) {
  const { step, onConfigChange } = props;
  const { t } = useI18n();
  const fieldId = useId();
  if (step.type === "run_command") return <RunCommandFields {...props} fieldId={fieldId} />;
  const cfg = step.config;
  const webhookBodyInvalid = (() => {
    if (step.type !== "call_webhook" || cfg.method === "GET") return false;
    const raw = String(cfg.body ?? "").trim();
    if (!raw) return false;
    try { JSON.parse(raw); return false; } catch { return true; }
  })();
  if (step.type === "send_notification") {
    return (
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-recipient`} className="ui-label">
          {t("playbooksPage.step.recipient")}
        </label>
        <UserDirectoryField
          id={`${fieldId}-recipient`}
          label={t("playbooksPage.step.recipientAria")}
          placeholder={t("playbooksPage.step.recipientPlaceholder")}
          value={String(cfg.recipientUserId ?? "")}
          onChange={recipientUserId => onConfigChange({ recipientUserId })}
        />
        <label htmlFor={`${fieldId}-subject`} className="ui-label">
          {t("playbooksPage.step.subject")}
        </label>
        <input
          id={`${fieldId}-subject`}
          value={String(cfg.subject ?? "")}
          aria-label={t("playbooksPage.step.subjectAria")}
          onChange={(e) => onConfigChange({ subject: e.target.value })}
          className={fieldInputClass}
        />
        <label htmlFor={`${fieldId}-body`} className="ui-label">
          {t("playbooksPage.step.body")}
        </label>
        <textarea
          id={`${fieldId}-body`}
          value={String(cfg.body ?? "")}
          onChange={(e) => onConfigChange({ body: e.target.value })}
          rows={2}
          className={`${fieldInputClass} resize-y`}
        />
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <label htmlFor={`${fieldId}-url`} className="ui-label">
        {t("playbooksPage.step.url")}
      </label>
      <input
        id={`${fieldId}-url`}
        value={String(cfg.url ?? "")}
        aria-label={t("playbooksPage.step.urlAria")}
        onChange={(e) => onConfigChange({ url: e.target.value })}
        placeholder="https://example.com/hook"
        className={fieldInputClass}
      />
      <label htmlFor={`${fieldId}-method`} className="ui-label">
        {t("playbooksPage.step.method")}
      </label>
      <select
        id={`${fieldId}-method`}
        value={String(cfg.method ?? "POST")}
        onChange={(e) => onConfigChange({ method: e.target.value })}
        className={fieldInputClass}
      >
        {(["GET", "POST", "PUT"] as const).map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
      <label htmlFor={`${fieldId}-headers`} className="ui-label">
        {t("playbooksPage.step.webhookHeaders")}
      </label>
      <textarea
        id={`${fieldId}-headers`}
        rows={2}
        autoComplete="off"
        spellCheck={false}
        defaultValue={cfg.headers ? JSON.stringify(cfg.headers, null, 2) : ""}
        className={`${monoFieldInputClass} resize-y`}
        onChange={event => {
          const field = event.currentTarget;
          const headers = parseWebhookHeaders(field.value);
          field.setCustomValidity(headers === null ? t("playbooksPage.step.webhookHeadersInvalid") : "");
          if (headers !== null) onConfigChange({ headers });
        }}
      />
      {cfg.method !== "GET" && (
        <div className="space-y-2">
          <label htmlFor={`${fieldId}-webhook-body`} className="ui-label">
            {t("playbooksPage.step.webhookBody")}
          </label>
          <textarea
            id={`${fieldId}-webhook-body`}
            value={String(cfg.body ?? "")}
            onChange={(e) => onConfigChange({ body: e.target.value })}
            rows={2}
            aria-invalid={webhookBodyInvalid || undefined}
            className={`${monoFieldInputClass} resize-y`}
          />
          {webhookBodyInvalid && <p className="text-xs text-[var(--danger)]">{t("playbooksPage.step.webhookBodyInvalid")}</p>}
        </div>
      )}
    </div>
  );
}
