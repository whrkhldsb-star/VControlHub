"use client";

import { useRef } from "react";

import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import type { PageInfo } from "@/lib/http/pagination";

export type ListedFolder = { name: string; displayName?: string; path?: string; relativePath?: string | null; storageNodeId?: string | null };
export type ListedFile = { id: string; name: string; entryType: string; relativePath: string; sizeLabel?: string | null; storageNodeId: string };
export type NodeFolderPage = { folders: ListedFolder[]; files: ListedFile[]; pagination?: PageInfo; syncWarning?: string | null };

/** Where a listed folder leads: its path below the node's root. */
export function listedFolderPath(folder: ListedFolder): string {
  return (folder.relativePath || folder.path || folder.name).replace(/^\/+|\/+$/g, "");
}

/**
 * One page of a folder of a storage node, as the file manager lists it (/api/files/list): only what the account
 * may read, of its customer. The first page asks the node for the folder anew; a later page reads the index that
 * the first one wrote (`sync=0`), so paging through a remote folder does not list it again and again; `refresh()`
 * asks the node again whatever the page. While another folder or page of the same node loads, the last one stays
 * on screen; what was listed for another node is never shown as this one's.
 */
export function useNodeFolderListing({ nodeId, path, page, errorFallback }: { nodeId: string; path: string; page: number; errorFallback: string }) {
  const syncNext = useRef(false);
  const read = useApiResource<{ nodeId: string; listing: NodeFolderPage }>({
    key: nodeId ? JSON.stringify([nodeId, path, page]) : null,
    fetcher: async (signal) => {
      const params = new URLSearchParams({ nodeId, page: String(page) });
      if (path) params.set("path", path);
      if (page > 1 && !syncNext.current) params.set("sync", "0");
      syncNext.current = false;
      return { nodeId, listing: await api.get<NodeFolderPage>(`/api/files/list?${params}`, { signal }) };
    },
    keepPreviousData: true,
    errorFallback,
  });
  return {
    listing: read.data?.nodeId === nodeId ? read.data.listing : null,
    loading: read.loading,
    error: read.error,
    reload: read.reload,
    refresh: () => {
      syncNext.current = true;
      return read.reload();
    },
  };
}
