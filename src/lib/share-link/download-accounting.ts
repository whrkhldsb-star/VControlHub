import { ValidationError } from "@/lib/errors";

/** No password was presented (or the unlock ran out): the page asks for it instead of showing an error. */
export class SharePasswordRequiredError extends ValidationError {}
/** A password was presented and is wrong: the one outcome that counts as a guess. */
export class SharePasswordIncorrectError extends ValidationError {}

/**
 * Whether every download the link allows has been handed out.
 *
 * Past this point a file is read only with the signed view pass of a download
 * that was counted for it (download-ticket.ts). The access log is not asked:
 * it used to recognise "the client that was just counted" by address and
 * browser name for six hours, which let any `Range: bytes=1-` request from
 * such a client (or from anyone sharing its address) read the file again
 * without being counted (FR2-P2-3).
 */
export function shareDownloadLimitReached(share: { maxDownloads: number | null; accessCount: number }) {
  return share.maxDownloads != null && share.accessCount >= share.maxDownloads;
}
