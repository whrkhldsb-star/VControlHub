"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Download,
  Eye,
  FolderOpen,
  HardDrive,
  ImageIcon,
  LinkIcon,
  Music2,
  Star,
  Tag,
  Video,
  X,
} from "@/components/icons";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";
import { supportsLinkedStorageCopy } from "@/lib/storage/client";
import { ConfirmDialog } from "@/components/confirm-dialog";

import {
  buildMediaLinks,
  getErrorMessage,
  storageLabel,
  type MediaItem,
} from "./media-item-helpers";
import { MediaCover } from "./media-item-cover";
import { Badge, Chip, Notice } from "@/components/ui-primitives";

import { RowActionsMenu } from "@/components/row-actions-menu";
import { MenuItem } from "@/components/ui/menu";
import { Dialog } from "@/components/ui/dialog";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { isImeComposition } from "@/lib/ui/keyboard";
export type { MediaItem } from "./media-item-helpers";

function useMediaMetadata(item: MediaItem) {
  const { t } = useI18n();
  const [fav, setFav] = useState(item.favorite);
  const [tags, setTags] = useState(item.tags || []);
  const [showTagInput, setShowTagInput] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [mutationError, setMutationError] = useState<string | null>(null);

  // Saves of one card go out one after another, in click order: two PATCHes
  // in flight could land in either order and leave the older value saved
  // while the newer one is shown. A failure rolls back to the last saved
  // value, and only if no newer change of that field was made since.
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const saved = useRef({ favorite: item.favorite, tags: item.tags || [] });
  const intent = useRef({ favorite: 0, tags: 0 });

  // Keep local optimistic state aligned when list refresh replaces `item` props.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a refreshed list replaces what was shown ahead of it
    setFav(item.favorite);
    setTags(item.tags || []);
    saved.current = { favorite: item.favorite, tags: item.tags || [] };
  }, [item.id, item.favorite, item.tags]);

  const persist = (patch: { favorite: boolean } | { tags: string[] }) => {
    const field = "favorite" in patch ? "favorite" : "tags";
    const version = ++intent.current[field];
    const run = async () => {
      try {
        await api.patch(`/api/media/${item.id}`, patch);
        saved.current = { ...saved.current, ...patch };
      } catch (error) {
        if (intent.current[field] === version) {
          if (field === "favorite") setFav(saved.current.favorite);
          else setTags(saved.current.tags);
        }
        setMutationError(getErrorMessage(error, t("mediaItemCard.updateErrorFallback")));
      }
    };
    const next = saveQueue.current.then(run, run);
    saveQueue.current = next;
    return next;
  };

  const toggleFav = async () => {
    const next = !fav;
    setFav(next);
    setMutationError(null);
    await persist({ favorite: next });
  };

  const addTag = async () => {
    const tag = newTag.trim();
    if (!tag || tags.includes(tag)) return;
    const next = [...tags, tag];
    setTags(next);
    setNewTag("");
    setShowTagInput(false);
    setMutationError(null);
    await persist({ tags: next });
  };

  const removeTag = async (tag: string) => {
    const next = tags.filter((x) => x !== tag);
    setTags(next);
    setMutationError(null);
    await persist({ tags: next });
  };

  return {
    fav, toggleFav, tags, mutationError, editingTags, setEditingTags,
    showTagInput, setShowTagInput, newTag, setNewTag, addTag, removeTag,
  };
}

function useImagePublishing(item: MediaItem) {
  const { t } = useI18n();
  const [imageBedUrl, setImageBedUrl] = useState<string | null>(null);
  const [imageBedUrlCopied, setImageBedUrlCopied] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [confirmPublish, setConfirmPublish] = useState(false);

  const publishAsImageBed = async () => {
    if (!item.storageNode || item.mediaType !=="image") return;
    setPublishing(true);
    setPublishError(null);
    setImageBedUrl(null);
    try {
      const result = await api.post<{ publicUrl?: string; image?: { isPublic: boolean } }>("/api/images/publish-from-storage", {
        makePublic: true,
        storageNodeId: item.storageNode.id,
        relativePath: item.relativePath,
        filename: item.name,
      });
      if (!result.image?.isPublic || !result.publicUrl) throw new Error(t("mediaItemCard.publishErrorFallback"));
      const publicUrl = result.publicUrl;
      const absoluteUrl = publicUrl.startsWith("http")
        ? publicUrl
        : `${window.location.origin}${publicUrl}`;
      setImageBedUrl(absoluteUrl);
      // Said only when it happened: where nothing can copy, the link is on the card to copy by hand.
      setImageBedUrlCopied(await copyText(absoluteUrl));
    } catch (error) {
      setPublishError(getErrorMessage(error, t("mediaItemCard.publishErrorFallback")));
    } finally {
      setPublishing(false);
      setConfirmPublish(false);
    }
  };

  return { imageBedUrl, imageBedUrlCopied, publishError, publishing, confirmPublish, setConfirmPublish, publishAsImageBed };
}

export function MediaItemCard({
  item,
  canManage,
  canPublish = false,
  listHref,
}: {
  item: MediaItem;
  canManage: boolean;
  canPublish?: boolean;
  /** URL of the list (filters and page) this card is shown in. */
  listHref?: string;
}) {
  const { t } = useI18n();
  const {
    fav, toggleFav, tags, mutationError, editingTags, setEditingTags,
    showTagInput, setShowTagInput, newTag, setNewTag, addTag, removeTag,
  } = useMediaMetadata(item);
  const {
    imageBedUrl, imageBedUrlCopied, publishError, publishing, confirmPublish, setConfirmPublish, publishAsImageBed,
  } = useImagePublishing(item);
  const { previewHref, downloadHref, sourceHref } = buildMediaLinks(item, listHref);

  return (
    <div data-card="" className="group overflow-hidden p-3 transition hover:-translate-y-0.5 hover:border-[var(--color-action-border)]/25 light:hover:border-[var(--color-action-border)] light:hover:shadow-md">
      <MediaCover item={item} sourceHref={previewHref} t={t} />
      <div className="mt-3 flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 text-[var(--text-muted)]" aria-hidden>
              {item.mediaType === "image" ? <ImageIcon size={14} /> : item.mediaType === "audio" ? <Music2 size={14} /> : <Video size={14} />}
            </span>
            <span
              className="truncate text-sm font-medium text-[var(--text-primary)]"
              title={item.name}
            >
              {item.name}
            </span>
          </div>
          <p
            className="mt-1 flex items-center gap-1 text-xs text-[var(--text-muted)]"
            title={item.relativePath}
          >
            <FolderOpen size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{item.relativePath}</span>
          </p>
          <div className="mt-1.5 flex items-center gap-1 text-xs text-[var(--text-muted)]">
            <HardDrive size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{storageLabel(item, t)}</span>
          </div>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => void toggleFav()}
            aria-label={
              fav
                ? t("mediaItemCard.favoriteRemove")
                : t("mediaItemCard.favoriteAdd")
            }
            className={`shrink-0 rounded p-1 transition min-h-11 min-w-11 ${fav ?"text-[var(--warning)] hover:text-[var(--warning)]" :"text-[var(--text-muted)] hover:text-[var(--warning)] opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"}`}
            title={
              fav
                ? t("mediaItemCard.favoriteRemove")
                : t("mediaItemCard.favoriteAdd")
            }
          >
            <Star size={16} fill={fav ?"currentColor" :"none"} />
          </button>
        )}
        {!canManage && fav && (
          <span className="shrink-0 p-1 text-[var(--warning)]" role="img" aria-label={t("mediaItemCard.favorite")}>
            <Star size={16} fill="currentColor" aria-hidden />
          </span>
        )}
        <RowActionsMenu name={item.name}>
        {previewHref ? (
          <MenuItem href={previewHref} icon={<Eye aria-hidden />}>
            {t("mediaItemCard.previewButton")}
          </MenuItem>
        ) : null}
        {downloadHref ? (
          <MenuItem href={downloadHref} download icon={<Download aria-hidden />}>{t("mediaItemCard.downloadButton")}</MenuItem>
        ) : null}
        {sourceHref ? (
          <MenuItem href={sourceHref} icon={<FolderOpen aria-hidden />}>
            {t("mediaItemCard.sourceFileButton")}
          </MenuItem>
        ) : null}
        {canPublish && item.mediaType ==="image" && supportsLinkedStorageCopy(item.storageNode?.driver) ? (
          <MenuItem
            icon={<LinkIcon aria-hidden />}
            onSelect={() => setConfirmPublish(true)}
            disabled={publishing}
          >
            {publishing
              ? t("mediaItemCard.publishing")
              : t("mediaItemCard.publishToImageBed")}
          </MenuItem>
        ) : null}
        {canManage && <MenuItem icon={<Tag aria-hidden />} onSelect={() => setEditingTags(true)}>{t("ux.editTags")}</MenuItem>}
        {!canManage && tags.map(tag => <MenuItem key={tag} href={`/media?tag=${encodeURIComponent(tag)}`}>#{tag}</MenuItem>)}
        </RowActionsMenu>
      </div>
      {confirmPublish && <ConfirmDialog
        open title={t("mediaItemCard.publishToImageBed")}
        description={t("mediaItemCard.publishNotice", { name: item.name })}
        confirmLabel={t("mediaItemCard.makePublic")} cancelLabel={t("common.cancel")}
        busy={publishing} onCancel={() => setConfirmPublish(false)} onConfirm={publishAsImageBed}
      />}
      {imageBedUrl ? (
        <Notice tone="success" compact className="mt-2">
          {t(imageBedUrlCopied ? "mediaItemCard.imageBedUrlCopied" : "mediaItemCard.imageBedUrlGenerated")}:
          <a
            href={imageBedUrl}
            target="_blank"
            rel="noreferrer"
            className="break-all underline"
          >
            {imageBedUrl}
          </a>
        </Notice>
      ) : null}
      {publishError ? (
        <p role="alert" className="mt-2 text-xs text-[var(--danger)]">
          {publishError}
        </p>
      ) : null}
      {mutationError ? (
        <p role="alert" className="mt-2 text-xs text-[var(--danger)]">
          {mutationError}
        </p>
      ) : null}
      {canManage && editingTags && <Dialog open title={t("ux.editItemTags", { name: item.name })} onClose={() => { setEditingTags(false); setShowTagInput(false); }}>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {tags.map((tag) => (
            <Badge tone="accent" className="inline-flex items-center gap-1" key={tag}
             >
              <Link
                href={`/media?tag=${encodeURIComponent(tag)}`}
                className="hover:underline"
              >
                #{tag}
              </Link>
              <button
                type="button"
                onClick={() => void removeTag(tag)}
                aria-label={t("mediaItemCard.removeTag", { tag })}
                title={t("mediaItemCard.removeTag", { tag })}
                className="text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                <X size={12} aria-hidden />
              </button>
            </Badge>
          ))}
          {showTagInput ? (
            <input
              autoFocus
              value={newTag}
              aria-label={t("mediaItemCard.newTagAriaLabel")}
              onChange={(e) => setNewTag(e.target.value)}
              onKeyDown={(e) => {
                // Enter and Escape that an input method takes for its candidates are not for the tag.
                if (isImeComposition(e)) return;
                if (e.key ==="Enter") void addTag();
                if (e.key ==="Escape") setShowTagInput(false);
              }}
              onBlur={() => {
                if (newTag.trim()) void addTag();
                else setShowTagInput(false);
              }}
              className={cn(UI_INPUT, "min-h-[var(--control-height-sm)] w-24 rounded-full px-2.5 py-0.5 text-xs")}
              placeholder={t("mediaItemCard.newTagPlaceholder")}
            />
          ) : (
            <Chip
              dashed
              icon={<Tag aria-hidden />}
              onClick={() => setShowTagInput(true)}
            >
              {t("mediaItemCard.addTag")}
            </Chip>
          )}
        </div>
      </Dialog>}
    </div>
  );
}
