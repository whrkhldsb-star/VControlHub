import { canArchiveShare } from "@/lib/share-link/download";
import Link from "next/link";
import { AlertTriangle, Download, File, Folder, LinkIcon } from "@/components/icons";

import { hashShareToken, listShareDirectoryFiles, peekShareToken } from "@/lib/share-link/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { formatDateTime } from "@/lib/datetime/format";
import { headers, cookies } from "next/headers";
import { getShareDownloadTicketCookieName, getShareViewPassCookieName, readShareDownloadTicket, readShareViewPass } from "@/lib/share-link/download-ticket";
import { shareDownloadLimitReached } from "@/lib/share-link/download-accounting";
import { sharePreviewKind } from "@/lib/share-link/preview";
import { SharePasswordGate } from "./share-password-gate";
import { isPlayable, SharePlayer, SharePreview } from "./share-preview";
import { ShareDownloadLink } from "./share-download-link";
import { getErrorMessage } from "@/lib/http/error-message";
import { checkRateLimitAsync, getClientIp, rateLimitIpKey } from "@/lib/rate-limit";
import { Notice } from "@/components/ui-primitives";
import { findDirectoryMedia, ShareDirectory } from "./share-directory";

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

async function readSharePage(token: string, query: Record<string, string | string[] | undefined> | undefined) {
  let folder = "";
  let after: string | undefined;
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
        if (exhausted && pass) {
          files = await listShareDirectoryFiles(share, { countedPaths: pass.paths });
          files = files.filter(file => pass?.covers(shareId, file.relativePath));
          if (!canDownloadRoot && !files.length) errorMessage = t("sharePage.exhausted", locale);
        } else {
          folder = typeof query?.folder === "string" ? query.folder : "";
          after = typeof query?.after === "string" ? query.after : undefined;
          files = await listShareDirectoryFiles(share, { folder, after });
        }
      }
    } catch (err) {
      errorMessage = getErrorMessage(err, t("sharePage.invalidToken", locale));
    }
  }

  return { locale, share, files, folder, after, canDownloadRoot, errorMessage };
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
  const query = await searchParams;
  const relock = query?.relock === "1";
  const { locale, share, files, folder, after, canDownloadRoot, errorMessage } = await readSharePage(token, query);

  const isPreviewOnly = share?.permissionLevel === "preview";
  // What a preview-only file link can show: it used to show nothing but "downloads are disabled".
  const sharedFileName = share ? (share.path ?? "").split("/").filter(Boolean).pop() || share.name || "" : "";
  const filePreviewKind = share && share.entryType !== "DIRECTORY" ? sharePreviewKind(sharedFileName) : null;
  const shareUrl = `/share/${encodeURIComponent(token)}`;
  const inlineUrl = `/api/share/${encodeURIComponent(token)}?inline=1`;
  const play = typeof query?.play === "string" ? query.play : "";
  if (share && !errorMessage && !share.locked && play) {
    if (share.entryType === "DIRECTORY") {
      const media = findDirectoryMedia({ token, root: share.path, folder, after, files, play });
      if (media) return <SharePlayer {...media} locale={locale} />;
    } else if (play === "1" && isPlayable(filePreviewKind)) {
      return <SharePlayer name={share.name || sharedFileName} kind={filePreviewKind} href={inlineUrl} back={shareUrl} locale={locale} />;
    }
  }
  // A picture, a video or a sound is shown here as well when it may be downloaded. Under a download limit it waits for
  // a press: looking at the file counts as one.
  const shownHere = !isPreviewOnly && share && !share.locked && share.maxDownloads == null && (filePreviewKind === "image" || isPlayable(filePreviewKind));
  // `locked` is true until this visitor holds a valid ticket; `hasPassword`
  // stays true after the password was given, so it must not keep the gate up.
  const isLocked = Boolean(share?.locked);
  const guarded = Boolean(share && (share.hasPassword || (!share.locked && share.maxDownloads != null)));
  const unlockPage = Boolean(play) || share?.entryType === "DIRECTORY";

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
                resumePlayback={Boolean(play)}
                label={t(play ? "sharePage.passwordRequiredPlayback" : unlockPage ? "sharePage.passwordRequiredFolder" : "sharePage.passwordRequired", locale)}
                placeholder="••••••"
                submitLabel={t(unlockPage ? "sharePage.unlock" : "sharePage.downloadFile", locale)}
                failedLabel={t(unlockPage ? "sharePage.unlockFailed" : "sharePage.downloadFailed", locale)}
                failedStatusTemplate={t(unlockPage ? "sharePage.unlockFailedStatus" : "sharePage.downloadFailedStatus", locale, { status: "{status}" })}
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
                      href={inlineUrl}
                      name={sharedFileName}
                      kind={filePreviewKind}
                      locale={locale}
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
                      href={inlineUrl}
                      name={sharedFileName}
                      kind={filePreviewKind}
                      locale={locale}
                    />
                  ) : null}
                  <a href={isPlayable(filePreviewKind) ? shareUrl + "?play=1" : inlineUrl} target="_blank" rel="noreferrer" data-action-button data-size="lg" data-variant="primary" className="flex items-center justify-center gap-2">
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

            {share.entryType === "DIRECTORY" && !share.locked && (
              <ShareDirectory
                token={token}
                locale={locale}
                root={share.path}
                folder={folder}
                after={after}
                files={files}
                previewOnly={isPreviewOnly}
                guarded={guarded}
                canArchive={!isPreviewOnly && canDownloadRoot && !folder && canArchiveShare(share.storageNode)}
              />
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
