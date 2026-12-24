"use client";

import { appendDownloadFlag, buildNodeDownloadHref, buildSearchHref, containingFolderPath } from "@/app/files/file-entry-utils";

export interface MediaItem {
  id: string;
  name: string;
  relativePath: string;
  mediaType: string;
  size: bigint | number | string | null;
  favorite: boolean;
  tags: string[];
  mimeType: string;
  storageNode?: {
    id: string;
    name: string;
    basePath?: string;
    driver: string;
    directAccessMode?: string | null;
    publicBaseUrl?: string | null;
    server?: { name: string } | null;
  } | null;
}

export type MediaTFn = (key: string, vars?: Record<string, string | number>) => string;

export function storageLabel(m: MediaItem, t: MediaTFn) {
  const node = m.storageNode;
  if (!node) return t("mediaItemCard.unknownStorage");
  const serverName = node.server?.name ?? t("mediaItemCard.localServer");
  return `${serverName} · ${node.basePath ?? node.name}`;
}

export { getErrorMessage } from "@/lib/http/error-message";

export function mediaTypeLabel(mediaType: string, t: MediaTFn) {
  if (mediaType === "image") return t("mediaItemCard.type.image");
  if (mediaType === "video") return t("mediaItemCard.type.video");
  if (mediaType === "audio") return t("mediaItemCard.type.audio");
  return t("mediaItemCard.type.other");
}

/** `listHref` is the list the card is shown in, so the detail page can return to it and navigate within it. */
export function buildMediaLinks(item: MediaItem, listHref = "/media") {
  const node = item.storageNode;
  if (!node) return { previewHref: null, downloadHref: null, sourceHref: null };
  return {
    previewHref: `/media/${encodeURIComponent(item.id)}?from=${encodeURIComponent(listHref)}`,
    downloadHref: appendDownloadFlag(buildNodeDownloadHref(node.driver, node.id, item.relativePath)),
    sourceHref: buildSearchHref(containingFolderPath(item.relativePath), { nodeId: node.id, q: item.name }),
  };
}
