"use client";

import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { Copy, LinkIcon } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { Notice } from "@/components/ui-primitives";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import type { DraftIdentity } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { shareFileEntries, shareListText, shareOne } from "./share-link-client";
import { ShareReceiptNotice, useShareSubmission } from "./share-receipt";
import { useStorageIdentity } from "./storage-upload-provider";
import { DEFAULT_SHARE_POLICY, SharePolicyFields, sharePolicyPayload } from "./share-policy-fields";
import { useShareResults, type ShareValidity } from "./use-share-results";

type ShareTarget = { id: string; name: string; entryType: "FILE" | "DIRECTORY" };
export type DownloadShareTarget = { id: string; name: string; entryType: "DOWNLOAD" };
type CreatedShare = { share: ShareValidity; name: string; url: string };

/**
 * A public link for one entry, or one each for several selected
 * files: asked for in one request, so nothing is created when one of them
 * cannot be shared.
 */
export function ShareDialog({ targets, onClose, identity }: {
  targets: ShareTarget[] | [DownloadShareTarget];
  identity?: DraftIdentity;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { run, busyKey, error, setError } = useAsyncAction();
  const submission = useShareSubmission();
  const workspace = useStorageIdentity();
  const actor = identity ?? workspace;
  const busy = busyKey !== null;
  const [created, setCreated] = useShareResults<CreatedShare>();
  const [published, setPublished] = useState(false);
  const [policy, setPolicy] = useState(DEFAULT_SHARE_POLICY);
  const quick = policy.expiry === DEFAULT_SHARE_POLICY.expiry && !policy.password && !policy.maxDownloads;
  const [partialIndex, setPartialIndex] = useState(false);
  const { copy, feedback } = useCopyFeedback();
  const copied = feedback?.outcome === "copied" && (feedback.key !== "all" || created.length === targets.length) ? feedback.key : undefined;
  const single = targets.length === 1 ? targets[0]! : null;
  const copyKey = (entry: CreatedShare) => single ? "all" : entry.share?.id ?? entry.name;

  async function publish(shares: CreatedShare[]) {
    setCreated(shares);
    setPublished(true);
    setPolicy(DEFAULT_SHARE_POLICY);
    await copy(single ? shares[0]!.url : shareListText(shares), "all");
  }
  const tooMany = targets.length > SHARE_BATCH_MAX;
  const count = targets.length;

  async function create() {
    if (busy || tooMany || submission.receipt?.committed) return;
    const checked = sharePolicyPayload(policy);
    if (!checked.ok) return setError(t(checked.errorKey));
    const options = quick ? { quick: true } : checked.payload;
    await run("create", async () => {
      const link = (token: string) => `${window.location.origin}/share/${token}`;
      if (single) {
        const target = single.entryType === "DOWNLOAD" ? { downloadTaskId: single.id } : { fileEntryId: single.id };
        const data = await submission.submit(requestId => shareOne({ ...target, ...options, requestId }, actor));
        setPartialIndex(Boolean(data.indexing?.partial));
        const share = { name: single.name, url: link(data.token), share: data.share };
        await publish([share]);
      } else {
        const links = await submission.submit(requestId =>
          shareFileEntries(targets.map(target => target.id), { ...options, requestId }, actor));
        const names = new Map(targets.map((target) => [target.id, target.name]));
        const shares = links.map(({ share, token, fileEntryId }) => ({ share, name: names.get(fileEntryId) ?? fileEntryId, url: link(token) }));
        await publish(shares);
      }
    }, { fallback: t("sharesPage.button.errorFallback") });
  }

  const confirmTitle = single ? t("sharesPage.button.quickConfirmTitle") : t("sharesPage.button.quickConfirmTitleMany", { count });
  const action = single ? t("sharesPage.button.quickConfirmAction") : t("sharesPage.button.quickConfirmActionMany", { count });
  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      // A question while there is something to decide, then the name of what is shown.
      title={published
        ? (created.length <= 1 ? t("sharesPage.button.resultTitle") : t("sharesPage.button.resultTitleMany", { count: created.length }))
        : quick ? confirmTitle : t("sharesPage.picker.create")}
      description={single ? <span className="break-all">{single.name}</span> : undefined}
      footer={published ? (
        <>
          {created.length > 1 ? (
            <ActionButton variant="secondary" icon={<Copy aria-hidden />} onClick={() => void copy(shareListText(created), "all")}>
              {t(copied === "all" ? "sharesPage.button.copiedAll" : "sharesPage.button.copyAll")}
            </ActionButton>
          ) : null}
          <ActionButton onClick={onClose}>{t("filesPage.drive.done")}</ActionButton>
        </>
      ) : <>
        <ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("sharesPage.button.quickConfirmCancel")}</ActionButton>
        {tooMany ? null : (
          <ActionButton loading={busy} disabled={submission.receipt?.committed} icon={<LinkIcon aria-hidden />} onClick={() => void create()}>
            {quick ? action : t("sharesPage.picker.create")}
          </ActionButton>
        )}
      </>}
    >
      {published && !created.length ? <Notice tone="warning">{t("sharesPage.button.unavailable")}</Notice> : published ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-[var(--success)]">
            {created.length === 1
              ? t(copied === "all" ? "sharesPage.button.generatedAndCopied" : "sharesPage.button.generated")
              : t(copied === "all" ? "sharesPage.button.generatedManyAndCopied" : "sharesPage.button.generatedMany", { count: created.length })}
          </p>
          {partialIndex && <Notice tone="warning">{t("sharesPage.picker.indexPartial")}</Notice>}
          <ul className="flex max-h-[45vh] min-w-0 flex-col gap-2 overflow-y-auto">
            {created.map((share) => (
              <li key={share.url} className="flex min-w-0 flex-col gap-1">
                {created.length > 1 ? <span className="truncate text-xs font-medium text-[var(--text-primary)]" title={share.name}>{share.name}</span> : null}
                <div className="flex min-w-0 items-center gap-2">
                  <code className="min-w-0 flex-1 select-all break-all rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)]">{share.url}</code>
                  <ActionButton variant="secondary" icon={<Copy aria-hidden />} onClick={() => void copy(share.url, copyKey(share))}>
                    {t(copied === copyKey(share) ? "sharesPage.button.copied" : "sharesPage.button.copy")}
                  </ActionButton>
                </div>
                {share.share && <span className="text-xs text-[var(--text-muted)]">
                  {share.share.expiresAt
                    ? `${t("shares.expiresAt")}${t("common.colon")}${formatDateTime(share.share.expiresAt, locale)}`
                    : t("shares.neverExpires")}
                </span>}
              </li>
            ))}
          </ul>
          {feedback?.outcome === "failed" && <Notice tone="danger" compact>{t("sharesPage.picker.copyError")}</Notice>}
          <p className="text-xs text-[var(--text-muted)]">
            {t("sharesPage.button.saveBeforeClosing")}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {single ? null : (
            <ul className="flex max-h-40 min-w-0 flex-col gap-1 overflow-y-auto rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-3 py-2 text-sm text-[var(--text-primary)]">
              {targets.map((target) => <li key={target.id} className="truncate" title={target.name}>{target.name}</li>)}
            </ul>
          )}
          {tooMany ? (
            <Notice tone="warning">{t("sharesPage.button.tooMany", { max: SHARE_BATCH_MAX, count })}</Notice>
          ) : (
            <>
              <p className="text-sm text-[var(--text-secondary)]">
                {single
                  ? t(single.entryType === "DIRECTORY" ? "sharesPage.button.quickConfirmFolder" : "sharesPage.button.quickConfirmDescription")
                  : t("sharesPage.button.quickConfirmDescriptionMany")}
                {quick && " "}{quick && t(single ? "sharesPage.button.expiresIn" : "sharesPage.button.expireIn", { hours: QUICK_SHARE_DEFAULT_EXPIRY_HOURS })}
              </p>
              <SharePolicyFields idPrefix="share-confirm" value={policy} onChange={setPolicy} disabled={busy} />
            </>
          )}
          {error ? <Notice tone="danger">{error}</Notice> : null}
          <ShareReceiptNotice receipt={submission.receipt} onReset={() => { submission.reset(); setError(null); }} />
        </div>
      )}
    </Dialog>
  );
}
