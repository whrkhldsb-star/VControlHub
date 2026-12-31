import { api, type ApiRequestInit } from "@/lib/http/api-client";
import type { SharePolicyPayload } from "./share-policy-fields";
import type { CreatedLink } from "./use-share-results";

export type NewShare = CreatedLink & { fileEntryId: string };

export async function shareFileEntries(fileEntryIds: string[], policy: SharePolicyPayload & { quick?: boolean }, init?: ApiRequestInit) {
  const { shares } = await api.post<{ shares: NewShare[] }>("/api/share-links", { fileEntryIds, ...policy }, init);
  return shares;
}

export function shareListText(shares: { name: string; url: string }[]) {
  return shares.map(share => `${share.name}\n${share.url}`).join("\n\n");
}
