"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Plus } from "@/components/icons";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { NumberInput } from "@/components/ui/number-input";
import { Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

interface StorageNode {
  id: string;
  name: string;
}

// The account PasswordField requires a new password; share passwords are optional.
function PasswordField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <div>
      <label htmlFor="share-password" className="ui-label block mb-1">{t("sharesPage.create.password")}</label>
      <div className="flex items-center gap-2">
        <input id="share-password" type={visible ? "text" : "password"} autoComplete="new-password" value={value} onChange={e => onChange(e.target.value)} placeholder={t("sharesPage.create.passwordPlaceholder")} className={UI_INPUT} />
        <ActionButton size="xs" variant="ghost" type="button" aria-pressed={visible} onClick={() => setVisible(!visible)}>{t(visible ? "changePassword.hide" : "changePassword.show")}</ActionButton>
      </div>
    </div>
  );
}

export function CreateShareForm({ nodes }: { nodes: StorageNode[] }) {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [path, setPath] = useState("");
  const [entryType, setEntryType] = useState<"FILE" | "DIRECTORY">("DIRECTORY");
  const [permissionLevel, setPermissionLevel] = useState<"preview" | "download">("download");
  const [name, setName] = useState("");
  const [expiresIn, setExpiresIn] = useState("");
  const [maxDownloads, setMaxDownloads] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ token: string; indexPartial?: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const savingRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const shareUrl = result
    ? `${typeof window !== "undefined" ? window.location.origin : ""}/share/${result.token}`
    : "";

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      if (!(await copyText(shareUrl))) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      /* Not copied; the URL remains visible for manual copy. */
    }
  };

  const handleCreate = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    setResult(null);
    try {
      const body: Record<string, unknown> = { storageNodeId: nodeId, path, entryType, permissionLevel };
      if (name.trim()) body.name = name.trim();
      if (expiresIn) body.expiresInHours = Number(expiresIn);
      if (maxDownloads) body.maxDownloads = Number(maxDownloads);
      if (password && !password.trim()) { setError(t("backend.shareLink.passwordRequired")); return; }
      if (password) body.password = password;
      const data = await csrfFetch<{ token: string; indexing?: { partial?: boolean } }>("/api/share-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setResult({ token: data.token, indexPartial: Boolean(data.indexing?.partial) });
      clearIfUnchanged(setPath, path, "");
      clearIfUnchanged(setName, name, "");
      clearIfUnchanged(setExpiresIn, expiresIn, "");
      clearIfUnchanged(setMaxDownloads, maxDownloads, "");
      clearIfUnchanged(setPassword, password, "");
      router.refresh();
    } catch (e: unknown) {
      setError(getErrorMessage(e, t("sharesPage.create.errorFallback")));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div>
      {!open ? (
        <ActionButton type="button" variant="primary"
          onClick={() => setOpen(true)}>
          <Plus aria-hidden="true" className="h-4 w-4" />
          {t("sharesPage.create.title")}
        </ActionButton>
      ) : (
        <form onSubmit={e => { e.preventDefault(); if (nodeId && path.trim()) void handleCreate(); }} data-card className="p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="ui-title-group">{t("sharesPage.create.advancedTitle")}</h3>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{t("sharesPage.create.desc")}</p>
            </div>
            <ActionButton size="sm" variant="ghost" type="button" onClick={() => { setOpen(false); setResult(null); setError(""); }} className="text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)]">{t("common.collapse")}</ActionButton>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="ui-label block mb-1" htmlFor="createShareNode">{t("sharesPage.create.node")}</label>
              <select id="createShareNode" value={nodeId} onChange={(e) => setNodeId(e.target.value)} data-input className={cn(UI_INPUT)}>
                {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
              </select>
            </div>
            <div>
              <label className="ui-label block mb-1" htmlFor="createSharePath">{t("sharesPage.create.path")}</label>
              <input id="createSharePath" value={path} onChange={(e) => setPath(e.target.value)} placeholder={entryType === "DIRECTORY" ? t("sharesPage.create.pathPlaceholderDirectory") : t("sharesPage.create.pathPlaceholderFile")} data-input className={cn(UI_INPUT)} />
            </div>
            <div>
              <label className="ui-label block mb-1" htmlFor="createShareEntryType">{t("sharesPage.create.entryType")}</label>
              <select id="createShareEntryType" value={entryType} onChange={(e) => setEntryType(e.target.value as "FILE" | "DIRECTORY")} data-input className={cn(UI_INPUT)}>
                <option value="DIRECTORY">{t("sharesPage.create.entryType.DIRECTORY")}</option>
                <option value="FILE">{t("sharesPage.create.entryType.FILE")}</option>
              </select>
            </div>
            <div>
              <label className="ui-label block mb-1" htmlFor="createSharePermissionLevel">{t("sharesPage.create.permissionLevel")}</label>
              <select
                id="createSharePermissionLevel"
                value={permissionLevel}
                onChange={(e) => {
                  const level = e.target.value as "preview" | "download";
                  setPermissionLevel(level);
                  if (level === "preview") {
                    setMaxDownloads("");
                    setPassword("");
                  }
                }}
                data-input
                className={cn(UI_INPUT)}
              >
                <option value="download">{t("sharesPage.create.permissionLevel.download")}</option>
                <option value="preview">{t("sharesPage.create.permissionLevel.preview")}</option>
              </select>
            </div>
            <div>
              <label className="ui-label block mb-1" htmlFor="createShareName">{t("sharesPage.create.name")}</label>
              <input id="createShareName" value={name} onChange={(e) => setName(e.target.value)} data-input className={cn(UI_INPUT)} />
            </div>
            <div>
              <label htmlFor="share-expires-in" className="ui-label block mb-1">{t("sharesPage.create.expires")}</label>
              <NumberInput id="share-expires-in" integer min={0} value={Number(expiresIn)} onValueChange={n => setExpiresIn(n ? String(n) : "")} onBlur={e => { if (!e.target.value) setExpiresIn(""); }} placeholder="72" data-input className={cn(UI_INPUT)} />
            </div>
            {permissionLevel === "download" ? (
              <>
                <div>
                  <label htmlFor="share-max-downloads" className="ui-label block mb-1">{t("sharesPage.create.maxDownloads")}</label>
                  <NumberInput id="share-max-downloads" integer min={0} value={Number(maxDownloads)} onValueChange={n => setMaxDownloads(n ? String(n) : "")} onBlur={e => { if (!e.target.value) setMaxDownloads(""); }} placeholder={t("sharesPage.create.maxDownloadsPlaceholder")} data-input className={cn(UI_INPUT)} />
                </div>
                <PasswordField value={password} onChange={setPassword} />
              </>
            ) : (
              <Notice tone="warning" className="self-end sm:col-span-2">
                {t("sharesPage.create.previewPolicyHint")}
              </Notice>
            )}
          </div>

          {error && <Notice tone="danger" compact>{error}</Notice>}

          {result && (
            <Notice tone="success" className="mt-3" title={t("sharesPage.create.success")}>
              <p className="font-medium">{t("shares.copyNow")}</p>
              <div className="mt-1 flex items-center gap-2">
                <code className="ui-mono block flex-1 break-all text-xs text-[var(--text-primary)]">{shareUrl || `/share/${result.token}`}</code>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  type="button" onClick={handleCopy}
                  icon={copied ? <Check aria-hidden="true" className="h-4 w-4" /> : undefined}
                  className="shrink-0"
                >
                  {copied ? t("sharesPage.create.copied") : t("sharesPage.create.copy")}
                </ActionButton>
              </div>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{t("sharesPage.create.tokenWarning")}</p>
              {result.indexPartial ? (
                <p className="mt-1 text-xs text-[var(--warning)]">{t("sharesPage.picker.indexPartial")}</p>
              ) : null}
            </Notice>
          )}

          <ActionButton
            variant="primary"
            type="submit"
            disabled={saving || !nodeId || !path.trim()} className="mt-4"
          >
            {saving ? t("sharesPage.create.submitting") : t("sharesPage.create.submit")}
          </ActionButton>
        </form>
      )}
    </div>
  );
}
