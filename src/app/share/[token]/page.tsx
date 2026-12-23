import { storageDirectoryListing } from "@/lib/storage/drivers/capabilities";
import Link from "next/link";
import { AlertTriangle, Download, Eye, File, Folder, LinkIcon } from "@/components/icons";

import { listShareDirectoryFiles, peekShareToken, SHARE_DIRECTORY_LIST_LIMIT } from "@/lib/share-link/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { formatDateTime } from "@/lib/datetime/format";
import { formatBytes } from "@/lib/format/bytes";
import { headers, cookies } from "next/headers";
import { getShareDownloadTicketCookieName, getShareViewPassCookieName, readShareDownloadTicket, readShareViewPass } from "@/lib/share-link/download-ticket";
import { shareDownloadLimitReached } from "@/lib/share-link/download-accounting";
import { hashShareToken } from "@/lib/share-link/service";
import { sharePreviewKind } from "@/lib/share-link/preview";
import { SharePasswordGate } from "./share-password-gate";
import { SharePreview } from "./share-preview";
import { ShareDownloadLink } from "./share-download-link";
import { getErrorMessage } from "@/lib/http/error-message";
import { checkRateLimitAsync, getClientIp, rateLimitIpKey } from "@/lib/rate-limit";
import { Notice } from "@/components/ui-primitives";
import { EmptyState } from "@/components/page-shell";

export const dynamic = "force-dynamic";

/**
 * Per-IP throttle for the public share landing page. Unlike the download API
 * route (which already runs withRateLimit), this server component was
 * unthrottled while doing real work on every anonymous hit — a DB peek plus, for
 * directories, a storage-node/SFTP directory listing. That let a single client
 * hammer the storage backend for free. 30 renders/min/IP is generous for humans
 * yet caps automated abuse.
 */
const SHARE_PAGE_RENDER_LIMIT = { maxRequests: 30, windowMs: 60_000 };

function childRelativePath(root: string, path: string) {
  return path.split("/").slice(root.split("/").filter(Boolean).length).join("/");
}

function childHref(token: string, root: string, path: string) {
  const child = childRelativePath(root, path);
  return `/api/share/${encodeURIComponent(token)}/files?file=${encodeURIComponent(child)}`;
}

export default async function SharePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  // A download or "Open file" sent the visitor back here: the unlock had run out.
  const relock = (await searchParams)?.relock === "1";
  const locale = await getServerLocale();

  // Extract client IP and user-agent for access logging.
  const hdrs = await headers();
  // The same trusted-proxy rule as every other route (and the download API):
  // the first X-Forwarded-For entry is whatever the client wrote, so the
  // access log recorded a forged address and a rotating header slipped past
  // the per-IP render limit.
  const clientIp = getClientIp(new Request("http://share.invalid/", { headers: new Headers(hdrs) }));
  const ip = clientIp === "unknown" ? null : clientIp;
  const userAgent = hdrs.get("user-agent") || null;

  let share: Awaited<ReturnType<typeof peekShareToken>> | null = null;
  let files: Awaited<ReturnType<typeof listShareDirectoryFiles>> = [];
  let errorMessage = "";
  let canDownloadRoot = true;

  // Throttle before any DB / storage work so anonymous floods cannot amplify
  // into repeated backend I/O.
  const rateLimitId = `share-page:${rateLimitIpKey(ip)}`;
  const rate = await checkRateLimitAsync(rateLimitId, SHARE_PAGE_RENDER_LIMIT);
  if (!rate.allowed) {
    errorMessage = t("sharePage.tooManyRequests", locale);
  } else {
    try {
      const jar = await cookies();
      const ticket = jar.get(getShareDownloadTicketCookieName())?.value;
      // A ticket opens a protected share only for the password it was issued for.
      const grant = ticket ? readShareDownloadTicket(ticket, hashShareToken(token)) : null;
      share = await peekShareToken(token, {
        ip: ip ?? undefined,
        userAgent: userAgent ?? undefined,
        authorizedShareId: grant?.shareId ?? null,
        ...(grant ? { authorizedPasswordFingerprint: grant.passwordFingerprint } : {}),
      });
      // A counted visitor can continue opening exactly the files covered by the signed pass.
      const exhausted = share.locked ? share.limitReached : shareDownloadLimitReached(share);
      const pass = exhausted ? readShareViewPass(jar.get(getShareViewPassCookieName())?.value, hashShareToken(token)) : null;
      const shareId = share.id;
      canDownloadRoot = !exhausted || Boolean(pass?.covers(shareId, share.path));
      if (exhausted && (pass?.shareId !== shareId || (!share.locked && share.entryType === "FILE" && !canDownloadRoot))) {
        errorMessage = t("sharePage.exhausted", locale);
      } else if (!share.locked && share.entryType === "DIRECTORY" && share.storageNodeId) {
        files = await listShareDirectoryFiles(share);
        if (exhausted) {
          files = files.filter(file => pass?.covers(shareId, file.relativePath));
          if (!canDownloadRoot && !files.length) errorMessage = t("sharePage.exhausted", locale);
        }
      }
    } catch (err) {
      errorMessage = getErrorMessage(err, t("sharePage.invalidToken", locale));
    }
  }

  const isPreviewOnly = share?.permissionLevel === "preview";
  // What a preview-only file link can show: it used to show nothing but "downloads are disabled".
  const sharedFileName = share ? (share.path ?? "").split("/").filter(Boolean).pop() || share.name || "" : "";
  const filePreviewKind = share && share.entryType !== "DIRECTORY" ? sharePreviewKind(sharedFileName) : null;
  // A picture, a video or a sound is shown here as well when it may be downloaded. Under a download limit it waits for
  // a press: looking at the file counts as one.
  const shownHere = !isPreviewOnly && share && !share.locked && share.maxDownloads == null && (filePreviewKind === "image" || filePreviewKind === "video" || filePreviewKind === "audio");
  // `locked` is true until this visitor holds a valid ticket; `hasPassword`
  // stays true after the password was given, so it must not keep the gate up.
  const isLocked = Boolean(share && (share as { locked?: boolean }).locked);
  const guarded = Boolean(share && (share.hasPassword || (!share.locked && share.maxDownloads != null)));

  return (
    <div className="min-h-screen bg-[var(--page-bg)] px-4 py-12 text-[var(--text-primary)] sm:py-16">
      <div className="relative mx-auto w-full max-w-3xl">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-lg border border-[var(--accent-border)] bg-[var(--accent-bg)] text-[var(--accent)]">
            {errorMessage ? (
              <AlertTriangle aria-hidden="true" className="h-5 w-5" />
            ) : share?.entryType === "DIRECTORY" ? (
              <Folder aria-hidden="true" className="h-5 w-5" />
            ) : (
              <File aria-hidden="true" className="h-5 w-5" />
            )}
          </div>
          <p className="text-xs font-semibold text-[var(--accent)]">
            {t("sharePage.brand", locale)}
          </p>
          <h1 className="ui-title-page mt-2">
            {errorMessage ? t("sharePage.errorTitle", locale) : share?.entryType === "DIRECTORY" ? t("sharePage.directoryTitle", locale) : t("sharePage.fileTitle", locale)}
          </h1>
        </div>

        {errorMessage ? (
          <Notice tone="danger" className="text-center">
            {errorMessage}
          </Notice>
        ) : share ? (
          <div className="space-y-5">
            {isLocked && relock && (
              <Notice tone="warning">{t("sharePage.relock", locale)}</Notice>
            )}
            {isLocked && (
              <SharePasswordGate
                token={token}
                entryType={share.entryType}
                // For a folder the password opens the list of its files, and nothing is downloaded yet.
                label={t(share.entryType === "DIRECTORY" ? "sharePage.passwordRequiredFolder" : "sharePage.passwordRequired", locale)}
                placeholder="••••••"
                submitLabel={t(share.entryType === "DIRECTORY" ? "sharePage.unlock" : "sharePage.downloadFile", locale)}
                failedLabel={t(share.entryType === "DIRECTORY" ? "sharePage.unlockFailed" : "sharePage.downloadFailed", locale)}
                failedStatusTemplate={t(share.entryType === "DIRECTORY" ? "sharePage.unlockFailedStatus" : "sharePage.downloadFailedStatus", locale, { status: "{status}" })}
                networkLabel={t("common.networkError", locale)}
              />
            )}

            <div data-tile className="p-4">
              <p className="break-all text-base font-medium text-[var(--text-primary)]">
                {share.name || t("sharePage.fileTitle", locale)}
              </p>
              <dl className="mt-3 grid gap-x-10 gap-y-1.5 text-xs text-[var(--text-secondary)] sm:grid-cols-2">
                <div className="flex justify-between gap-3">
                  <dt>{t("sharePage.type", locale)}</dt>
                  <dd className="text-[var(--text-secondary)]">
                    {share.entryType === "DIRECTORY" ? t("sharePage.typeDirectory", locale) : t("sharePage.typeFile", locale)}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt>{t("sharePage.permissionLevel", locale)}</dt>
                  <dd className="text-[var(--text-secondary)]">
                    {share.permissionLevel === "preview" ? t("sharePage.permissionPreview", locale) : t("sharePage.permissionDownload", locale)}
                  </dd>
                </div>
                {share.expiresAt ? (
                  <div className="flex justify-between gap-3 sm:col-span-2">
                    <dt>{t("sharePage.expiresAt", locale)}</dt>
                    <dd className="text-[var(--text-secondary)]">
                      {formatDateTime(share.expiresAt, locale)}
                    </dd>
                  </div>
                ) : (
                  <div className="flex justify-between gap-3">
                    <dt>{t("sharePage.expires", locale)}</dt>
                    <dd className="text-[var(--text-secondary)]">{t("sharePage.permanent", locale)}</dd>
                  </div>
                )}
              </dl>
            </div>

            {!share.locked && share.entryType !== "DIRECTORY" && (
              isPreviewOnly ? (
                filePreviewKind ? (
                  <div className="space-y-3">
                    <SharePreview
                      href={`/api/share/${encodeURIComponent(token)}?inline=1`}
                      name={sharedFileName}
                      kind={filePreviewKind}
                      openLabel={t("sharePage.openPreview", locale)}
                    />
                    <p className="text-center text-xs text-[var(--text-muted)]">{t("sharePage.previewOnlyFile", locale)}</p>
                  </div>
                ) : (
                  <Notice tone="warning" className="text-center">
                    {t("sharePage.previewUnavailable", locale)}
                  </Notice>
                )
              ) : (
   <div className="grid gap-2 sm:grid-cols-2">
     {shownHere && filePreviewKind ? (
       <SharePreview
         className="sm:col-span-2"
         href={`/api/share/${encodeURIComponent(token)}?inline=1`}
         name={sharedFileName}
         kind={filePreviewKind}
         openLabel={t("sharePage.openPreview", locale)}
       />
     ) : null}
     <a href={`/api/share/${encodeURIComponent(token)}?inline=1`} target="_blank" rel="noreferrer" data-action-button data-size="lg" data-variant="primary" className="flex items-center justify-center gap-2">
       <LinkIcon aria-hidden="true" className="h-4 w-4" />
       {t("sharePage.openFile", locale)}
     </a>
     <ShareDownloadLink href={`/api/share/${encodeURIComponent(token)}`} token={token} guarded={guarded} data-action-button="" data-size="lg" data-variant="secondary" className="flex items-center justify-center gap-2">
       <Download aria-hidden="true" className="h-4 w-4" />
       {t("sharePage.downloadFile", locale)}
     </ShareDownloadLink>
   </div>
              )
            )}

            {share.entryType === "DIRECTORY" && !isLocked && (
              <div data-card className="p-4">
                <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <h2 className="ui-title-section">{t(isPreviewOnly ? "sharePage.filesTitle" : "sharePage.downloadable", locale)}</h2>
                    <span className="text-xs text-[var(--text-muted)]">{t("sharePage.maxIndexed", locale, { max: SHARE_DIRECTORY_LIST_LIMIT })}</span>
                  </div>
                  {!share.locked && !isPreviewOnly && canDownloadRoot && storageDirectoryListing(share.storageNode.driver) !== "remote-client" && (
                    <ShareDownloadLink
                      href={`/api/share/${encodeURIComponent(token)}?archive=1`}
                      token={token}
                      guarded={guarded}
                      data-action-button=""
                      data-variant="outline"
                      data-size="sm"
                      className="shrink-0"
                    >
                      <Download aria-hidden="true" />
                      {t("sharePage.downloadDirectory", locale)}
                    </ShareDownloadLink>
                  )}
                </div>
                {isPreviewOnly && (
                  <Notice tone="warning" compact className="mb-3 text-center">
                    {t("sharePage.previewOnly", locale)}
                  </Notice>
                )}
                {files.length > SHARE_DIRECTORY_LIST_LIMIT && (
                  <Notice tone="warning" compact className="mb-3 text-center">
                    {t("sharePage.listTruncated", locale, { max: SHARE_DIRECTORY_LIST_LIMIT })}
                  </Notice>
                )}
                {files.length === 0 ? (
                  <EmptyState text={t("sharePage.noFiles", locale)} />
                ) : (
                  <div className="divide-y divide-[var(--border)] light:divide-[var(--border)]">
                    {files.slice(0, SHARE_DIRECTORY_LIST_LIMIT).map((file) => (
                      <div key={file.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                        <div className="min-w-0">
                          <div className="break-all text-sm font-medium text-[var(--text-primary)]">{file.name}</div>
                          <div className="break-all text-xs text-[var(--text-muted)]">
                            {(() => {
                              const rel = childRelativePath(share.path, file.relativePath);
                              return rel && rel !== file.name ? `${rel} · ` : "";
                            })()}{formatBytes(file.size, { fallback: t("sharePage.sizeUnknown", locale) })}
                          </div>
                        </div>
                        {/* A preview-only folder link opens what the browser can show, inline, and nothing else. */}
                        {!share.locked && isPreviewOnly && sharePreviewKind(file.name) ? (
                          <a href={`${childHref(token, share.path, file.relativePath)}&inline=1`} target="_blank" rel="noreferrer" data-action-button data-size="sm" data-variant="secondary" className="inline-flex shrink-0 items-center gap-1.5">
                            <Eye aria-hidden="true" className="h-3.5 w-3.5" />
                            {t("sharePage.view", locale)}
                          </a>
                        ) : null}
                        {!share.locked && !isPreviewOnly && (
                          <div className="flex shrink-0 gap-2">
                            <a href={`${childHref(token, share.path, file.relativePath)}&inline=1`} target="_blank" rel="noreferrer" data-action-button data-size="sm" data-variant="secondary" className="inline-flex items-center gap-1.5">
                              <LinkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                              {t("sharePage.openFile", locale)}
                            </a>
                            <ShareDownloadLink href={childHref(token, share.path, file.relativePath)} token={token} guarded={guarded} data-action-button="" data-size="sm" data-variant="secondary" className="inline-flex items-center gap-1.5">
                              <Download aria-hidden="true" className="h-3.5 w-3.5" />
                              {t("sharePage.download", locale)}
                            </ShareDownloadLink>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : null}

        <div className="mt-6 text-center">
          <Link href="/" className="text-xs text-[var(--text-muted)] transition hover:text-[var(--text-secondary)] light:hover:text-[var(--text-disabled)]">
            {t("sharePage.brand", locale)}
          </Link>
        </div>
      </div>
    </div>
  );
}
