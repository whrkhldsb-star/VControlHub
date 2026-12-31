import { api, type ApiRequestInit } from "@/lib/http/api-client";
import { browserT, pageLocale } from "@/lib/i18n/browser-translations";
import type { SharePolicyPayload } from "./share-policy-fields";
import type { CreatedLink } from "./use-share-results";

export type NewShare = CreatedLink & { fileEntryId: string };

function unreadableReceipt() {
  return new Error(browserT("common.unreadableAnswer", pageLocale()));
}

/** An empty or truncated success response is still an unconfirmed write. */
export async function shareOne(body: { requestId: string; [field: string]: unknown }, init?: ApiRequestInit) {
  const result = await api.post<CreatedLink>("/api/share-links", body, init);
  if (!result?.token || typeof result.token !== "string") throw unreadableReceipt();
  return result;
}

export async function shareFileEntries(fileEntryIds: string[], policy: SharePolicyPayload & { quick?: boolean; requestId: string }, init?: ApiRequestInit) {
  const result = await api.post<{ shares: NewShare[] }>("/api/share-links", { fileEntryIds, ...policy }, init);
  const expected = new Set(fileEntryIds);
  if (!Array.isArray(result?.shares) || result.shares.length !== expected.size ||
      result.shares.some(share => !share?.token || typeof share.token !== "string" || !expected.delete(share.fileEntryId))) {
    throw unreadableReceipt();
  }
  return result.shares;
}

export function shareListText(shares: { name: string; url: string }[]) {
  return shares.map(share => `${share.name}\n${share.url}`).join("\n\n");
}
