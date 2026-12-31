import { shareFileEntries } from "@/components/storage/share-link-client";
import type { SharePolicyPayload } from "@/components/storage/share-policy-fields";
import type { CreatedLink } from "@/components/storage/use-share-results";
import { api, type ApiRequestInit } from "@/lib/http/api-client";
import { SHARE_BATCH_MAX } from "@/lib/share-link/policy";

export type SelectedEntry = {
  key: string;
  name: string;
  path: string;
  storageNodeId: string;
  sizeLabel?: string | null;
} & ({ entryType: "FILE"; id: string } | { entryType: "DIRECTORY" });

/** Folders have their own indexing report. Keep their position between groups of files. */
export function* shareBatches(items: SelectedEntry[]) {
  let files: SelectedEntry[] = [];
  for (const item of items) {
    if (item.entryType === "DIRECTORY" || files.length === SHARE_BATCH_MAX) {
      if (files.length) yield files;
      files = [];
    }
    if (item.entryType === "DIRECTORY") yield [item];
    else files.push(item);
  }
  if (files.length) yield files;
}

export async function createPickerBatch(batch: SelectedEntry[], policy: SharePolicyPayload, init: ApiRequestInit) {
  if (batch.length === 1) {
    const item = batch[0]!;
    const result = await api.post<CreatedLink>("/api/share-links", {
      storageNodeId: item.storageNodeId, path: item.path, entryType: item.entryType, name: item.name, ...policy,
    }, init);
    return [{ item, result }];
  }
  const files = new Map(batch.filter(item => item.entryType === "FILE").map(item => [item.id, item]));
  const links = await shareFileEntries([...files.keys()], policy, init);
  return links.map(result => ({ item: files.get(result.fileEntryId)!, result }));
}
