"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Star, Tag } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/page-shell";
import { ActionButton } from "@/components/action-button";
import { IconButton, InlineLoading, Notice, SegmentedTabs } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { UI_INPUT } from "@/lib/ui/classes";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { buildSearchHref } from "@/lib/files/file-links";
import { FilePreferencesDialog } from "./file-preferences-dialog";

type Preference = {
  fileEntryId: string;
  favorite: boolean;
  tags: string[];
  lastOpenedAt: string | null;
  fileEntry: {
    name: string;
    relativePath: string;
    storageNodeId: string;
    entryType: string;
    storageNode: { name: string };
  };
};
type Page = { items: Preference[]; nextCursor: string | null };
const EMPTY_PAGE: Page = { items: [], nextCursor: null };

/** Opens reported per entry within this window are the same visit. */
const OPEN_REPORT_WINDOW_MS = 5 * 60_000;
const recentOpens = new Map<string, number>();

export function recordFileOpen(fileEntryId: string) {
  // "Recently opened" shares the write budget with favourites and tags; a
  // click through thirty folders used to spend it and leave the next star
  // click with a 429. One report per entry per five minutes is all it needs.
  const now = Date.now();
  const last = recentOpens.get(fileEntryId);
  if (last !== undefined && now - last < OPEN_REPORT_WINDOW_MS) return;
  recentOpens.set(fileEntryId, now);
  if (recentOpens.size > 500) {
    for (const [id, at] of recentOpens) if (now - at >= OPEN_REPORT_WINDOW_MS) recentOpens.delete(id);
  }
  void api.patch("/api/files/preferences", { fileEntryId, opened: true }).catch(() => undefined);
}

/**
 * `favorite` is what the list already knows: the star showed every row of
 * the favorites list as not favorite until its dialog had been opened.
 */
export function FilePreferenceButton({ fileEntryId, favorite: knownFavorite = false }: { fileEntryId: string; favorite?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // The star shows the saved state, so a change that was cancelled does not stay on it.
  const [savedFavorite, setSavedFavorite] = useState<boolean | null>(null);
  const starred = savedFavorite ?? knownFavorite;
  return (
    <>
      <IconButton
        label={t("filePreferences.edit")}
        tone={starred ? "accent" : "neutral"}
        className="h-8 w-8"
        onClick={() => setOpen(true)}
      >
        <Star size={15} fill={starred ? "currentColor" : "none"} aria-hidden />
      </IconButton>
      {open ? (
        <FilePreferencesDialog fileEntryId={fileEntryId} favorite={starred} onClose={() => setOpen(false)} onFavoriteKnown={setSavedFavorite} />
      ) : null}
    </>
  );
}

export type FileCollectionMode = "favorites" | "recent" | "tags";

/**
 * The viewer's favorites, recently opened files and tags across every node.
 * Mount it with a `key` per opening so it starts on `initialMode`.
 */
export function FileCollectionsDialog({ open, initialMode = "favorites", onClose }: {
  open: boolean;
  initialMode?: FileCollectionMode;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const setOpen = (value: boolean) => {
    if (!value) onClose();
  };
  const [mode, setMode] = useState<FileCollectionMode>(initialMode);
  const [tag, setTag] = useState("");
  const [filter, setFilter] = useState("");
  const [cursor, setCursor] = useState<string | undefined>();
  const collection = useApiResource<Page>({
    key: open ? JSON.stringify([mode, filter, cursor ?? ""]) : null,
    fetcher: (signal) => api.get<Page>("/api/files/preferences", {
      params: {
        mode,
        ...(filter ? { tag: filter } : {}),
        ...(cursor ? { cursor } : {}),
      },
      signal,
    }),
    keepPreviousData: true,
  });
  const page = collection.data ?? EMPTY_PAGE;
  const busy = collection.loading;
  const error = collection.error;
  const { reload } = collection;
  const refresh = useCallback(() => {
    setCursor(undefined);
    void reload();
  }, [reload]);
  useEffect(() => {
    window.addEventListener("file-preferences-changed", refresh);
    return () =>
      window.removeEventListener("file-preferences-changed", refresh);
  }, [refresh]);
  return (
    <>
      <Dialog
        size="xl"
        open={open}
        onClose={() => setOpen(false)}
        title={t("filePreferences.collections")}
        footer={cursor || page.nextCursor ? <>
          {cursor ? (
            <ActionButton variant="secondary" disabled={busy} onClick={() => setCursor(undefined)}>
              {t("filePreferences.firstPage")}
            </ActionButton>
          ) : null}
          {page.nextCursor ? (
            <ActionButton variant="secondary" disabled={busy} onClick={() => setCursor(page.nextCursor ?? undefined)}>
              {t("filePreferences.nextPage")}
            </ActionButton>
          ) : null}
        </> : undefined}
      >
        <SegmentedTabs
          ariaLabel={t("filePreferences.collections")}
          className="mb-4"
          value={mode}
          onChange={(value) => {
            collection.setData(null);
            setMode(value as typeof mode);
            setCursor(undefined);
          }}
          items={(["favorites", "recent", "tags"] as const).map((value) => ({ id: value, label: t(`filePreferences.${value}`) }))}
        />
        {mode === "tags" ? (
          <form
            className="mb-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setFilter(tag.trim());
              setCursor(undefined);
            }}
          >
            <input
              aria-label={t("filePreferences.tags")}
              className={UI_INPUT}
              value={tag}
              maxLength={32}
              onChange={(event) => setTag(event.currentTarget.value)}
            />
            <ActionButton type="submit" variant="secondary" square aria-label={t("filesBrowserSpa.searchLabel")}>
              <Tag aria-hidden />
            </ActionButton>
          </form>
        ) : null}
        {error ? (
          <Notice tone="danger" className="mb-3" action={{ label: t("storageUpload.retry"), onClick: refresh }}>
            {error}
          </Notice>
        ) : null}
        {busy ? (
          <InlineLoading label={t("filesBrowserSpa.loading")} className="py-4" />
        ) : !page.items.length ? (
          <EmptyState text={t("filePreferences.empty")} />
        ) : (
          <ul className="divide-y divide-[var(--border-subtle)]">
            {page.items.map((item) => (
              <li
                key={item.fileEntryId}
                className="flex min-w-0 items-center gap-3 py-3"
              >
                <Link
                  onClick={() => {
                    recordFileOpen(item.fileEntryId);
                    setOpen(false);
                  }}
                  href={buildSearchHref(
                    item.fileEntry.entryType === "DIRECTORY"
                      ? item.fileEntry.relativePath
                      : item.fileEntry.relativePath
                          .split("/")
                          .slice(0, -1)
                          .join("/"),
                    {
                      nodeId: item.fileEntry.storageNodeId,
                      ...(item.fileEntry.entryType === "DIRECTORY"
                        ? {}
                        : { q: item.fileEntry.name }),
                    },
                  )}
                  className="min-w-0 flex-1"
                >
                  <p className="break-all text-sm font-medium">
                    {item.fileEntry.name}
                  </p>
                  <p className="break-all text-xs text-[var(--text-muted)]">
                    {item.fileEntry.storageNode.name} /{" "}
                    {item.fileEntry.relativePath}
                  </p>
                  <p className="break-words text-xs text-[var(--accent)]">
                    {item.tags.join(" · ")}
                  </p>
                </Link>
                <FilePreferenceButton fileEntryId={item.fileEntryId} favorite={item.favorite} />
              </li>
            ))}
          </ul>
        )}
      </Dialog>
    </>
  );
}
