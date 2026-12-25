"use client";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { supportsLinkedStorageCopy } from "@/lib/storage/client";

export type LinkedStorageNode = { id: string; name: string; driver: string; serverName?: string | null };

/** The list comes 500 nodes a page; it is read to its end, within reason. */
const MAX_PAGES = 20;

/**
 * The storage nodes a picture can be uploaded to ("write") or published from ("read"). Both keep a linked copy,
 * which only LOCAL and SFTP nodes can hold: a WebDAV or File Agent node was offered and then refused every time.
 */
export function useLinkedStorageNodes(operation: "read" | "write", enabled = true) {
  const { t } = useI18n();
  return useApiResource({
    key: enabled ? operation : null,
    errorFallback: t("imageUpload.nodesFailed"),
    fetcher: async (signal) => {
      const nodes: LinkedStorageNode[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ operation, ...(cursor ? { cursor } : {}) });
        const data = await api.get<{ nodes: LinkedStorageNode[]; nextCursor?: string }>(`/api/storage/nodes?${query}`, { signal });
        nodes.push(...data.nodes.filter((node) => supportsLinkedStorageCopy(node.driver)));
        cursor = data.nextCursor;
        if (!cursor) break;
      }
      return nodes;
    },
  });
}
