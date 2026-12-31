import { Download, Eye, Folder, LinkIcon } from "@/components/icons";
import { EmptyState } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { formatBytes } from "@/lib/format/bytes";
import { encodePageCursor } from "@/lib/http/page-cursor";
import { t, type Locale } from "@/lib/i18n/translations";
import { sharePreviewKind } from "@/lib/share-link/preview";
import { SHARE_DIRECTORY_LIST_LIMIT, type listShareDirectoryFiles } from "@/lib/share-link/service";
import { ShareDownloadLink } from "./share-download-link";
import { isPlayable } from "./share-preview";

type Props = {
  token: string;
  locale: Locale;
  root: string;
  folder: string;
  after?: string;
  files: Awaited<ReturnType<typeof listShareDirectoryFiles>>;
  previewOnly: boolean;
  guarded: boolean;
  canArchive: boolean;
};

function folderHref(token: string, folder: string, after?: string, play?: string) {
  const params = new URLSearchParams();
  if (folder) params.set("folder", folder);
  if (after) params.set("after", after);
  if (play) params.set("play", play);
  return `/share/${encodeURIComponent(token)}${params.size ? "?" + params : ""}`;
}

function childHref(token: string, child: string) {
  return `/api/share/${encodeURIComponent(token)}/files?file=${encodeURIComponent(child)}`;
}

/** Compare by depth so the share root can be empty or have a different spelling on a case-insensitive node. */
function shareRelativePath(root: string, path: string) {
  const rootDepth = root.split("/").filter(Boolean).length;
  return path.split("/").slice(rootDepth).join("/");
}

/** Resolve playback only from the current listing, which may be limited to files covered by a view pass. */
export function findDirectoryMedia({ token, root, folder, after, files, play }:
  Pick<Props, "token" | "root" | "folder" | "after" | "files"> & { play: string }) {
  const file = files.slice(0, SHARE_DIRECTORY_LIST_LIMIT).find(entry =>
    entry.entryType === "FILE" && shareRelativePath(root, entry.relativePath) === play);
  if (!file) return null;
  const kind = sharePreviewKind(file.name);
  if (!isPlayable(kind)) return null;
  return { name: file.name, kind, href: childHref(token, play) + "&inline=1", back: folderHref(token, folder, after) };
}

function FileActions({ token, locale, previewOnly, guarded, child, name, folder, after }:
  Pick<Props, "token" | "locale" | "previewOnly" | "guarded" | "folder" | "after"> & { child: string; name: string }) {
  const kind = sharePreviewKind(name);
  if (previewOnly && !kind) return null;
  const href = childHref(token, child);
  const open = isPlayable(kind) ? folderHref(token, folder, after, child) : href + "&inline=1";
  const Icon = previewOnly ? Eye : LinkIcon;
  return (
    <div className="flex shrink-0 gap-2">
      <a href={open} target="_blank" rel="noreferrer" data-action-button data-size="sm" data-variant="secondary">
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        {t(previewOnly ? "sharePage.view" : "sharePage.openFile", locale)}
      </a>
      {!previewOnly && (
        <ShareDownloadLink href={href} token={token} guarded={guarded} data-action-button="" data-size="sm" data-variant="secondary">
          <Download aria-hidden="true" className="h-3.5 w-3.5" />
          {t("sharePage.download", locale)}
        </ShareDownloadLink>
      )}
    </div>
  );
}

export function ShareDirectory({ token, locale, root, folder, after, files, previewOnly, guarded, canArchive }: Props) {
  const page = files.slice(0, SHARE_DIRECTORY_LIST_LIMIT);
  const last = files.length > page.length ? page.at(-1) : null;
  const parent = folder.split("/").slice(0, -1).join("/");
  return (
    <div data-card className="p-4">
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="ui-title-section break-all">{folder || t(previewOnly ? "sharePage.filesTitle" : "sharePage.downloadable", locale)}</h2>
          <span className="text-xs text-[var(--text-muted)]">{t("sharePage.maxIndexed", locale, { max: SHARE_DIRECTORY_LIST_LIMIT })}</span>
        </div>
        {folder ? (
          <a href={folderHref(token, parent)} data-action-button data-variant="outline" data-size="sm">{t("sharePage.parent", locale)}</a>
        ) : canArchive && (
          <ShareDownloadLink href={`/api/share/${encodeURIComponent(token)}?archive=1`} token={token} guarded={guarded} data-action-button="" data-variant="outline" data-size="sm" className="shrink-0">
            <Download aria-hidden="true" />
            {t("sharePage.downloadDirectory", locale)}
          </ShareDownloadLink>
        )}
      </div>
      {previewOnly && <Notice tone="warning" compact className="mb-3 text-center">{t("sharePage.previewOnly", locale)}</Notice>}
      {page.length === 0 && <EmptyState text={t("sharePage.noFiles", locale)} />}
      <div className="divide-y divide-[var(--border)]">
        {page.map(file => {
          const child = shareRelativePath(root, file.relativePath);
          if (file.entryType === "DIRECTORY") {
            // Following a folder link performs a storage scan and consumes one public page request.
            return (
              <a key={file.id} href={folderHref(token, child)} className="flex items-center gap-2 break-all py-3 text-sm font-medium text-[var(--accent)]">
                <Folder aria-hidden="true" className="h-4 w-4 shrink-0" />{file.name}
              </a>
            );
          }
          return (
            <div key={file.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <div className="break-all text-sm font-medium">{file.name}</div>
                <div className="break-all text-xs text-[var(--text-muted)]">
                  {!folder && child !== file.name ? `${child} · ` : ""}
                  {formatBytes(file.size, { fallback: t("sharePage.sizeUnknown", locale) })}
                </div>
              </div>
              <FileActions token={token} locale={locale} previewOnly={previewOnly} guarded={guarded} child={child} name={file.name} folder={folder} after={after} />
            </div>
          );
        })}
      </div>
      {(after || last) && (
        <div className="mt-3 flex justify-end gap-2">
          {after && <a href={folderHref(token, folder)} data-action-button data-variant="outline" data-size="sm">{t("sharePage.first", locale)}</a>}
          {last && (
            <a href={folderHref(token, folder, encodePageCursor({ name: last.name, id: last.id }))} data-action-button data-variant="outline" data-size="sm">
              {t("sharePage.next", locale)}
            </a>
          )}
        </div>
      )}
    </div>
  );
}
