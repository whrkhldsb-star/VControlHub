import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";

/** No password was presented (or the unlock ran out): the page asks for it instead of showing an error. */
export class SharePasswordRequiredError extends ValidationError {}
/** A password was presented and is wrong: the one outcome that counts as a guess. */
export class SharePasswordIncorrectError extends ValidationError {}

/** Whether every download the link allows has been handed out. */
export function shareDownloadLimitReached(share: { maxDownloads: number | null; accessCount: number }) {
  return share.maxDownloads != null && share.accessCount >= share.maxDownloads;
}

/** How long the ranges of a download belong to the download the same client was counted for. */
const RECENT_SHARE_DOWNLOAD_MS = 6 * 60 * 60 * 1000;

/**
 * Whether this client (address and browser) was counted for a download of the
 * share a moment ago. The later byte ranges of that download are not another
 * one (S3-P2-7). Without an address nobody is recognised.
 */
export async function hasRecentShareDownload(shareLinkId: string, ip: string | undefined, userAgent: string | undefined) {
  if (!ip || ip === "unknown") return false;
  const found = await prisma.shareAccessLog.findFirst({
    where: {
      shareLinkId,
      action: "download",
      ip,
      userAgent: userAgent ?? null,
      accessedAt: { gt: new Date(Date.now() - RECENT_SHARE_DOWNLOAD_MS) },
    },
    select: { id: true },
  });
  return found !== null;
}
