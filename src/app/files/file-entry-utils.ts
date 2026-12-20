import {
  ARCHIVE_MIME_SET,
  CSV_MIME_SET,
  DIRECT_ACCESS_ROUTE,
  EXTENDED_TEXT_MIME_SET,
  findStorageDriverCapabilities,
  MARKDOWN_MIME_SET,
  OFFICE_MIME_SET,
  previewMimeType,
} from "@/lib/storage/client";
import { formatDate as formatDay, formatDateTime, formatShortTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/translations";

export type EntryCapabilities = {
  canRead: boolean;
  canWrite: boolean;
  canDelete: boolean;
};

export type StorageEntry = {
  id: string;
  name: string;
  entryType: string;
  mimeType?: string | null;
  relativePath: string;
  size?: bigint | number | null;
  sizeLabel: string;
  previewable: boolean;
  localEditable?: boolean;
  directAccess: { mode: string; href?: string; description: string };
  storageNode: { id: string; name: string; driver: string; serverId?: string | null };
  capabilities?: EntryCapabilities | null;
  updatedAt?: Date | string;
};

export type FileProp = {
  id: string;
  name: string;
  entryType: string;
  mimeType?: string | null;
  relativePath: string;
  sizeBytes?: number | string | null;
  sizeLabel: string;
  previewable: boolean;
  localEditable?: boolean;
  directAccessMode: string;
  directAccessHref?: string | null;
  directAccessDescription: string;
  storageNodeId: string;
  storageNodeName: string;
  storageNodeDriver: string;
  storageNodeServerId?: string | null;
  capabilities?: EntryCapabilities | null;
  updatedAt?: string | null;
  /** Starred by the viewer. */
  favorite?: boolean;
};

const EXTENDED_PREVIEW_MIMES = new Set([
  "image/svg+xml",
  ...EXTENDED_TEXT_MIME_SET,
  ...CSV_MIME_SET,
  ...MARKDOWN_MIME_SET,
]);

export function buildSearchHref(path: string, extra?: Record<string, string>) {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value) params.set(key, value);
    }
  }
  const qs = params.toString();
  return qs ? `/files?${qs}` : "/files";
}

/** The hub's own download route for a file on a node of this driver. */
export function buildNodeDownloadHref(driver: string, nodeId: string, relativePath: string) {
  const capabilities = findStorageDriverCapabilities(driver);
  if (!capabilities) throw new Error("Unsupported storage driver");
  const params = capabilities.transport === "filesystem"
    ? new URLSearchParams({ path: relativePath, ...(nodeId ? { nodeId } : {}) })
    : new URLSearchParams({ nodeId, path: relativePath });
  return `${capabilities.downloadEndpoint}?${params.toString()}`;
}

export function buildProxyDownloadHref(entry: StorageEntry) {
  return buildNodeDownloadHref(entry.storageNode.driver, entry.storageNode.id, entry.relativePath);
}

/** Listing, compression and extraction run against the hub's own disk. */
export function supportsLocalArchives(driver: string) {
  return findStorageDriverCapabilities(driver)?.transport === "filesystem";
}

export function isRemoteArchive(entry: Pick<StorageEntry, "mimeType" | "storageNode"> & { name?: string }) {
  return ARCHIVE_MIME_SET.has(previewMimeType(entry.mimeType, entry.name)) && !supportsLocalArchives(entry.storageNode.driver);
}

/** The menu unpacks into a new folder. Single-file .gz stays in the preview page. */
export function getArchiveExtractionOptions(file: FileProp, canWrite: boolean) {
  const showExtract = canWrite && /\.(zip|jar|tar|tgz|tar\.gz)$/i.test(file.name);
  const local = supportsLocalArchives(file.storageNodeDriver);
  return { extractable: showExtract && local, extractLocalOnly: showExtract && !local };
}

export function buildArchiveDownloadHref(input: {
  storageNodeId?: string | null;
  relativePath?: string | null;
}) {
  if (!input.storageNodeId || !input.relativePath) return null;
  const params = new URLSearchParams({
    nodeId: input.storageNodeId,
    path: input.relativePath,
  });
  return `/api/storage/archive-download?${params.toString()}`;
}

/**
 * The hub's issuing route for a file whose node serves downloads directly, else null. The listing marks such
 * a file with that same-site route. An address on another site, stored or from an older listing, is never
 * followed, and the link is rebuilt from the entry: the browser only ever asks the hub for a gateway link.
 */
export function buildDirectDownloadHref(entry: StorageEntry) {
  if (
    !findStorageDriverCapabilities(entry.storageNode.driver)?.supportsDirectAccess ||
    entry.directAccess.mode !== "direct-url" ||
    !entry.directAccess.href?.startsWith(`${DIRECT_ACCESS_ROUTE}?`)
  ) {
    return null;
  }
  const params = new URLSearchParams({ nodeId: entry.storageNode.id, path: entry.relativePath });
  return `${DIRECT_ACCESS_ROUTE}?${params.toString()}`;
}

export function appendDownloadFlag(href: string) {
  return `${href}${href.includes("?") ? "&" : "?"}download=1`;
}

/** The Download action follows the node's direct-access policy; previews and inline viewing stay on the relay. */
export function buildForcedDownloadHref(entry: StorageEntry) {
  return appendDownloadFlag(buildDirectDownloadHref(entry) ?? buildProxyDownloadHref(entry));
}

/**
 * Well-known config file → systemd unit mapping. When the user opens a
 * config file on a SFTP-backed server, we surface a "保存并重载" button
 * for these matches so the change can take effect without an SSH session.
 *
 * Add to this map carefully — false positives lead to silent reload attempts
 * against a service that isn't installed on the target host (exit=1 noise).
 */
const RELOADABLE_CONFIG_MAP: Record<string, { kind: "systemd"; unit: string } | { kind: "compose" }> = {
  "nginx.conf": { kind: "systemd", unit: "nginx" },
  "redis.conf": { kind: "systemd", unit: "redis-server" },
  "sshd_config": { kind: "systemd", unit: "sshd" },
  "httpd.conf": { kind: "systemd", unit: "httpd" },
  "my.cnf": { kind: "systemd", unit: "mysql" },
  "docker-compose.yml": { kind: "compose" },
  "docker-compose.yaml": { kind: "compose" },
  "compose.yaml": { kind: "compose" },
  "compose.yml": { kind: "compose" },
};

export function deriveReloadTarget(entry: StorageEntry): {
  kind: "systemd" | "compose";
  unit?: string;
} | null {
  if (findStorageDriverCapabilities(entry.storageNode.driver)?.serverBinding !== "ssh") return null;
  if (!entry.storageNode.serverId) return null;
  const basename = entry.name.toLowerCase();
  const target = RELOADABLE_CONFIG_MAP[basename];
  if (!target) return null;
  if (target.kind === "systemd") return { kind: "systemd", unit: target.unit };
  return { kind: "compose" };
}

/**
 * Whether the viewer may edit the entry: the caller's answer when it has one — the list and the details
 * drawer resolve the entry's capabilities with the account's storage:write as the fallback, so an entry
 * listed without capabilities no longer opens with the Edit button for a read-only account, whose save was
 * then refused — else the entry's own capabilities. The preview page checks the write access again
 * on the server before it offers editing, whatever the link says.
 */
export function entryEditable(entry: Pick<StorageEntry, "localEditable" | "capabilities">, canWrite?: boolean) {
  return Boolean(entry.localEditable) && (canWrite ?? entry.capabilities?.canWrite !== false);
}

export function getPreviewHref(entry: StorageEntry, options: { canWrite?: boolean } = {}) {
  const mime = previewMimeType(entry.mimeType, entry.name);
  const editable = entryEditable(entry, options.canWrite);
  const isPreviewableMime =
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("image/") ||
    mime === "application/pdf" ||
    mime.startsWith("text/") ||
    OFFICE_MIME_SET.has(mime) ||
    ARCHIVE_MIME_SET.has(mime) ||
    EXTENDED_PREVIEW_MIMES.has(mime);
  if (isPreviewableMime) {
    const previewHref = buildProxyDownloadHref(entry);
    const params = new URLSearchParams({
      href: previewHref,
      name: entry.name,
      type: mime,
      driver: entry.storageNode.driver,
      ...(entry.storageNode.id ? { nodeId: entry.storageNode.id } : {}),
      ...(entry.relativePath ? { relativePath: entry.relativePath } : {}),
      // The preview page warns before loading a large text file by this.
      ...(entry.size != null ? { size: String(entry.size) } : {}),
      // A reader gets the viewer without the Edit button: saving would only be refused.
      ...(editable ? { fileEntryId: entry.id, editable: "1" } : {}),
      ...(entry.storageNode.serverId
        ? { serverId: entry.storageNode.serverId }
        : {}),
    });
    const reloadTarget = editable ? deriveReloadTarget(entry) : null;
    if (reloadTarget) {
      params.set("reloadKind", reloadTarget.kind);
      if (reloadTarget.unit) params.set("reloadUnit", reloadTarget.unit);
    }
    return `/files/preview?${params.toString()}`;
  }
  return buildProxyDownloadHref(entry);
}

export function getPreviewActionCopy(entry: StorageEntry, t: (key: string, vars?: Record<string, string | number>) => string) {
  const mime = previewMimeType(entry.mimeType, entry.name);
  if (OFFICE_MIME_SET.has(mime)) {
    return {
      label: t("filesPage.preview.officeAria", { name: entry.name }),
      title: t("filesPage.preview.officeTitle"),
    };
  }
  if (ARCHIVE_MIME_SET.has(mime)) {
    const local = supportsLocalArchives(entry.storageNode.driver);
    return {
      label: local
        ? t("filesPage.preview.archiveAria", { name: entry.name })
        : t("filesPage.preview.archiveRemoteAria", { name: entry.name }),
      title: local
        ? t("filesPage.preview.archiveLocalTitle")
        : t("filesPage.preview.archiveRemoteTitle"),
    };
  }
  return {
    label: t("filesPage.preview.defaultAria", { name: entry.name }),
    title: t("filesPage.preview.defaultTitle"),
  };
}

/** Files UI timestamps — Invalid Date guarded + Asia/Shanghai via shared datetime helpers. */
export function formatDate(date: Date | string | null | undefined, locale?: Locale): string {
  return formatDateTime(date, locale ?? "zh");
}

/**
 * Modification time for drive rows: date and minutes, no seconds. It never
 * depends on "now" ("today", "3 hours ago"), so the server render and the
 * hydrating browser always print the same text.
 */
export function formatEntryTime(date: Date | string | null | undefined, locale: Locale = "zh"): string {
  const day = formatDay(date, locale, "");
  return day ? `${day} ${formatShortTime(date, locale, "")}`.trim() : "—";
}

/** Just the date, for grid tiles. */
export function formatEntryDay(date: Date | string | null | undefined, locale: Locale = "zh"): string {
  return formatDay(date, locale, "—");
}

/**
 * A server-made thumbnail for images on nodes the server can read (local
 * disk, SFTP). WebDAV images and every other type show their type icon: the
 * grid must never pull full-size originals for each tile.
 */
export function getThumbnailUrl(entry: Pick<StorageEntry, "id" | "mimeType" | "storageNode" | "updatedAt">): string | null {
  const mime = (entry.mimeType ?? "").toLowerCase();
  if (!mime.startsWith("image/")) return null;
  const capabilities = findStorageDriverCapabilities(entry.storageNode.driver);
  if (capabilities?.transport !== "filesystem" && capabilities?.serverBinding !== "ssh") return null;
  const version = entry.updatedAt ? `?v=${encodeURIComponent(String(entry.updatedAt))}` : "";
  return `/api/files/${encodeURIComponent(entry.id)}/thumbnail${version}`;
}

/**
 * Build a `/media?...` link that pre-fills the media library search
 * with this entry's name and (when the mime type maps to a known
 * media kind) a `type` filter. The media library page already wires
 * `q` and `type` query params into its search form, so this is just
 * a thin URL builder that lives next to the other `build*` helpers
 * to keep the detail panel chunk free of inline URLSearchParams
 * plumbing.
 */
export function getMediaTypeFromMime(mime: string | null | undefined): "image" | "video" | "audio" | null {
  const value = mime ?? "";
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("video/")) return "video";
  if (value.startsWith("audio/")) return "audio";
  return null;
}

export function buildMediaLibraryHref(entry: StorageEntry): string {
  const params = new URLSearchParams({ q: entry.name });
  const mediaType = getMediaTypeFromMime(entry.mimeType);
  if (mediaType) params.set("type", mediaType);
  return `/media?${params.toString()}`;
}

/** Parent folder of a relative path ("a/b/c.png" → "a/b"; root → ""). */
export function containingFolderPath(relativePath: string) {
  const segments = relativePath.split("/").filter(Boolean);
  segments.pop();
  return segments.join("/");
}

export function toStorageEntry(file: FileProp): StorageEntry {
  return {
    id: file.id,
    name: file.name,
    entryType: file.entryType,
    mimeType: file.mimeType,
    relativePath: file.relativePath,
    size: file.sizeBytes == null ? null : BigInt(file.sizeBytes),
    sizeLabel: file.sizeLabel,
    previewable: file.previewable,
    localEditable: file.localEditable ?? false,
    directAccess: {
      mode: file.directAccessMode,
      href: file.directAccessHref ?? undefined,
      description: file.directAccessDescription,
    },
    storageNode: {
      id: file.storageNodeId,
      name: file.storageNodeName,
      driver: file.storageNodeDriver,
      ...(file.storageNodeServerId
        ? { serverId: file.storageNodeServerId }
        : {}),
    },
    capabilities: file.capabilities,
    updatedAt: file.updatedAt ?? undefined,
  };
}

/** Tags typed by hand: comma or Chinese comma separated, trimmed, empties dropped. */
export function parseTagInput(value: string): string[] {
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}
