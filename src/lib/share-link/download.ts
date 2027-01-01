import { randomUUID } from "node:crypto";
import { z } from "zod";

import { NotFoundError, ValidationError } from "@/lib/errors";
import { apiError } from "@/lib/http/api-error";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { isRequestHttps } from "@/lib/http/request-https";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { lockStorageFileOverwrite, serveVideoQuality } from "@/lib/storage";
import { isDocumentNavigation, resolveShareDownloadAccess, type ResolvedShare, type ShareDownloadRequest } from "./download-access";
import { shareDownloadLimitReached } from "./download-accounting";
import { openShareResponse } from "./download-stream";
import { measureShareResponse } from "./download-response";
export { canArchiveShare } from "./download-stream";
import {
  createShareDownloadTicket,
  extendShareViewPass,
  getShareDownloadTicketCookieName,
  getShareViewPassCookieName,
  SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS,
} from "./download-ticket";
import { sharePreviewKind } from "./preview";
import {
  assertShareStillAt,
  normalizeSharePath,
  recordShareDownload,
  releaseShareQuotaClaim,
  shareIgnoresCase,
} from "./service";

function ticketCookie(request: Request, name: string, value: string, maxAgeSeconds: number) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${isRequestHttps(request) ? "; Secure" : ""}`;
}

export async function serveShareDownload(input: ShareDownloadRequest, head: boolean) {
  const access = await resolveShareDownloadAccess(input, head);
  if (access instanceof Response) return access;
  const { request, tokenHash, locale } = input;
  const { share, clientIp, userAgent, authorizedShareId, viewPass } = access;

  let release: (() => Promise<void>) | undefined;
  let receipt: string | undefined;
  let response: Response | undefined;
  const landingPage = () => new Response(null, {
    status: 303, headers: { location: `/share/${encodeURIComponent(input.token)}`, "cache-control": "no-store" },
  });
  const limitReached = () => {
    if (!head && isDocumentNavigation(request)) return landingPage();
    const refused = apiError({ code: "NOT_FOUND", message: t("backend.shareLink.maxDownloadsExceeded", locale), status: 404 });
    refused.headers.set("x-share-exhausted", "1");
    return refused;
  };
  try {
    const target = shareRequestTarget(share, request, locale);
    if (target instanceof Response) return target;
    // A preview-only link serves a file the browser shows without running anything from it, inline, and
    // nothing else: no archive, no attachment, no other type (lib/share-link/preview.ts).
    const previewOnly = share.permissionLevel === "preview";
    const previewKind = sharePreviewKind(target.targetPath.split("/").pop() || share.name || target.targetPath);
    if (previewOnly && (target.wantsArchive || !target.inline || !previewKind)) {
      return apiError({ code: "FORBIDDEN", message: t("backend.shareLink.previewOnly", locale), status: 403 });
    }
    const passCovers = viewPass?.covers(share.id, target.targetPath) ?? false;
    // Only a client that proves it was counted for this very file may read it once the limit is reached,
    // and the proof is the signed pass. A Range header is not one: `Range: bytes=1-` used to be let through
    // here and then matched against the access log by address and browser name alone, so for six hours
    // after one counted download anyone behind the same address (or anyone repeating the request) read
    // the rest of the file as often as they liked, whatever maxDownloads said.
    if (!passCovers && shareDownloadLimitReached(share)) return limitReached();
    release = await lockStorageFileOverwrite(share.storageNodeId, share.path);
    const video = !head && target.inline && !target.wantsArchive && previewKind === "video"
      && new URL(request.url).searchParams.has("quality");
    const openOriginal = async (sourceRequest: Request) => {
      await assertShareStillAt(share.id, share.storageNodeId, share.path);
      return openShareResponse(share, sourceRequest, head, locale, {
        ...target, preview: previewOnly, requireSize: video,
      });
    };
    // Only the viewer's response spends a download and records traffic. Decoder seeks stay under this path lock.
    response = video ? await serveVideoQuality(request, openOriginal) : await openOriginal(request);
    // A look at a preview-only link is not a download: it is neither counted nor given a download pass.
    if (!head && response.ok && !previewOnly) {
      request.signal.throwIfAborted();
      // One download is counted once. A video played in the page arrives as dozens of range
      // requests, and "Open file" followed by "Download" as two: each used to count, so one viewing used
      // up a link limited to a few downloads. Not counted again: a file this browser was already counted
      // for. Its pass names the file and is signed for this link, so nothing else stands in for it; a
      // client that keeps no cookies is counted for each request it makes, wherever in the file it
      // starts.
      if (!passCovers) {
        if (shareDownloadLimitReached(share)) {
          await response.body?.cancel().catch(() => {});
          return limitReached();
        }
        receipt = randomUUID();
        await recordShareDownload(share, receipt, clientIp ?? undefined, userAgent);
      }
    }
    const unlock = release;
    release = undefined;
    await unlock();
    if (receipt) request.signal.throwIfAborted();
    if (response.ok) {
      // Each use renews the unlock: it runs out after half an hour without one.
      if (authorizedShareId === share.id) {
        response.headers.append("set-cookie", ticketCookie(request, getShareDownloadTicketCookieName(),
          createShareDownloadTicket({ shareId: share.id, tokenHash, passwordHash: share.passwordHash }), SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS));
      }
      if (receipt) {
        const pass = extendShareViewPass(viewPass, { shareId: share.id, tokenHash, path: target.targetPath });
        response.headers.append("set-cookie", ticketCookie(request, getShareViewPassCookieName(), pass.value, pass.maxAgeSeconds));
      }
      if (!head) return measureShareResponse(response, { shareLinkId: share.id, receipt, ip: clientIp, userAgent });
    }
    return response;
  } catch (error) {
    await response?.body?.cancel().catch(() => {});
    if (receipt) await releaseShareQuotaClaim(share.id, receipt);
    // Another visitor may have claimed the last download while this one waited for the lock.
    if (error instanceof NotFoundError && !head && isDocumentNavigation(request)) return landingPage();
    return apiError({ code: "NOT_FOUND", message: t("apiShareToken.invalidToken", locale), status: 404 });
  } finally {
    await release?.();
  }
}

function shareRequestTarget(share: ResolvedShare, request: Request, locale: Locale) {
  const node = share.storageNode;
  const ignoreCase = shareIgnoresCase(node);
  let targetPath = share.path;
  let query: { path?: string; archive: boolean; inline: boolean };
  try {
    query = parseSearchParams(
      request,
      z.object({
        path: z.string().regex(/\S/).optional(),
        archive: z
          .string()
          .optional()
          .transform((value) => value === "1"),
        inline: z
          .string()
          .optional()
          .transform((value) => value === "1"),
      }),
    );
  } catch (err) {
    // A malformed query ("?path=", "?path=a&path=b") escaped as a 500 after the download had been counted: a
    // one-time link was used up by it. It is a 400, and the claim is given back.
    if (!(err instanceof ValidationError)) throw err;
    return apiError({ code: "VALIDATION_FAILED", message: err.message, status: 400 });
  }
  const { path: childPath, archive, inline } = query;
  const wantsArchive = archive;
  if (wantsArchive && share.entryType !== "DIRECTORY") {
    return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.notPackagable", locale), status: 400 });
  }
  if (share.entryType === "DIRECTORY") {
    if (wantsArchive) {
      targetPath = share.path;
    } else {
      if (!childPath) return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.directoryNeedsChild", locale), status: 400 });
      try {
        targetPath = normalizeSharePath(childPath);
      } catch {
        return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.invalidPath", locale), status: 400 });
      }
      const rootParts = share.path.split("/");
      const childParts = targetPath.split("/");
      const inShare = rootParts.every((part, index) => ignoreCase
        ? part.toLowerCase() === childParts[index]?.toLowerCase()
        : part === childParts[index]);
      if (!inShare) {
        return apiError({ code: "FORBIDDEN", message: t("apiShareToken.outOfRange", locale), status: 403 });
      }
      // Keep the granted root's spelling even if a Windows directory enables per-folder case sensitivity.
      targetPath = [...rootParts, ...childParts.slice(rootParts.length)].join("/");
    }
  } else if (share.entryType !== "FILE") {
    return apiError({ code: "VALIDATION_FAILED", message: t("apiShareToken.notDownloadable", locale), status: 400 });
  }
  return { targetPath, wantsArchive, inline, ignoreCase };
}
