"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Plus } from "@/components/icons";
import type { DraftIdentity } from "@/lib/http/api-client";
import { shareOne } from "@/components/storage/share-link-client";
import { ShareReceiptNotice, useShareSubmission } from "@/components/storage/share-receipt";
import { useI18n } from "@/lib/i18n/use-locale";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { useShareResults, type ShareValidity } from "@/components/storage/use-share-results";
import { DEFAULT_SHARE_POLICY, SharePolicyFields, sharePolicyPayload } from "@/components/storage/share-policy-fields";
import { Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

interface StorageNode {
  id: string;
  name: string;
}

export function CreateShareForm({ nodes, identity }: { nodes: StorageNode[]; identity?: DraftIdentity }) {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [path, setPath] = useState("");
  const [entryType, setEntryType] = useState<"FILE" | "DIRECTORY">("DIRECTORY");
  const [permissionLevel, setPermissionLevel] = useState<"preview" | "download">("download");
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState(DEFAULT_SHARE_POLICY);
  const [saving, setSaving] = useState(false);
  const [[result], setResults] = useShareResults<{ share: ShareValidity; url: string; path: string; indexPartial: boolean }>();
  const copying = useCopyFeedback(2000);
  const copied = copying.feedback?.outcome === "copied";
  const [error, setError] = useState("");

  const savingRef = useRef(false);
  const submission = useShareSubmission();

  const handleCreate = async () => {
    if (savingRef.current || submission.receipt?.committed) return;
    setError("");
    const checked = sharePolicyPayload(policy);
    if (!checked.ok) { setError(t(checked.errorKey)); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      const body = { storageNodeId: nodeId, path, entryType, permissionLevel, ...(name.trim() ? { name: name.trim() } : {}), ...checked.payload };
      const data = await submission.submit(requestId => shareOne({ ...body, requestId }, identity));
      // Only a successful creation can replace the previous one-time link.
      copying.clear();
      setResults([{ share: data.share, url: `${window.location.origin}/share/${data.token}`, path, indexPartial: Boolean(data.indexing?.partial) }]);
      clearIfUnchanged(setPath, path, "");
      clearIfUnchanged(setName, name, "");
      clearIfUnchanged(setPolicy, policy, DEFAULT_SHARE_POLICY);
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
            <ActionButton size="sm" variant="ghost" type="button" disabled={saving} onClick={() => { setOpen(false); setResults([]); copying.clear(); }} className="text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)]">{t("common.collapse")}</ActionButton>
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
                  if (level === "preview") setPolicy((current) => ({ ...current, password: "", maxDownloads: "" }));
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
          </div>
          <SharePolicyFields idPrefix="create-share" value={policy} onChange={setPolicy} expiryOnly={permissionLevel === "preview"} />
          {permissionLevel === "preview" ? <Notice tone="warning" className="mt-3">{t("sharesPage.create.previewPolicyHint")}</Notice> : null}

          {error && <Notice tone="danger" compact>{error}</Notice>}
          <ShareReceiptNotice receipt={submission.receipt} onReset={() => { submission.reset(); setError(""); }} />

          {result && (
            <Notice tone="success" className="mt-3" title={t("sharesPage.create.success")}>
              <p className="break-all">{result.path}</p>
              <p className="font-medium">{t("shares.copyNow")}</p>
              <div className="mt-1 flex items-center gap-2">
                <code className="ui-mono block flex-1 break-all text-xs text-[var(--text-primary)]">{result.url}</code>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  type="button" onClick={() => void copying.copy(result.url)}
                  icon={copied ? <Check aria-hidden="true" className="h-4 w-4" /> : undefined}
                  className="shrink-0"
                >
                  {copied ? t("sharesPage.create.copied") : t("sharesPage.create.copy")}
                </ActionButton>
              </div>
              {copying.feedback?.outcome === "failed" && (
                <Notice tone="danger" compact>{t("sharesPage.picker.copyError")}</Notice>
              )}
              <p className="mt-1 text-xs text-[var(--text-muted)]">{t("sharesPage.create.tokenWarning")}</p>
              {result.indexPartial ? (
                <p className="mt-1 text-xs text-[var(--warning)]">{t("sharesPage.picker.indexPartial")}</p>
              ) : null}
            </Notice>
          )}

          <ActionButton
            variant="primary"
            type="submit"
            disabled={saving || !nodeId || !path.trim() || submission.receipt?.committed} className="mt-4"
          >
            {saving ? t("sharesPage.create.submitting") : t("sharesPage.create.submit")}
          </ActionButton>
        </form>
      )}
    </div>
  );
}
