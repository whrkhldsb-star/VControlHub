"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { ImageIcon, Music2, Video } from "@/components/icons";
import { formatBytes } from "@/lib/format/bytes";

import {
  mediaTypeLabel,
  type MediaItem,
  type MediaTFn,
} from "./media-item-helpers";

export function MediaCover({
  item,
  sourceHref,
  t,
}: {
  item: MediaItem;
  sourceHref: string | null;
  t: MediaTFn;
}) {
  // A picture the server cannot make a thumbnail of (its content is no picture, it is gone) shows the type icon.
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const fileHref = `/api/media/${encodeURIComponent(item.id)}/stream`;
  const thumbHref = `/api/media/${encodeURIComponent(item.id)}/thumbnail`;
  const coverClass ="absolute inset-0 h-full w-full object-cover transition duration-300 group-hover:scale-105";
  const typeBadge = (
    <span className="absolute left-2 top-2 z-10 rounded-lg border border-black/10 bg-[color-mix(in_srgb,var(--surface)_40%,#000)] px-2 py-0.5 text-xs font-medium text-[var(--text-primary)] backdrop-blur light:border-[var(--border)]/30">
      {mediaTypeLabel(item.mediaType, t)}
    </span>
  );
  const icon =
    item.mediaType ==="audio" ? (
      <Music2 size={32} />
    ) : item.mediaType ==="video" ? (
      <Video size={32} />
    ) : (
      <ImageIcon size={32} />
    );
  const fallback = (
    <div className="absolute inset-0 flex items-center justify-center bg-[linear-gradient(135deg,var(--accent-bg),var(--surface-elevated))] text-[var(--accent)]">
      {icon}
    </div>
  );
  // Avoid N concurrent /stream opens for video covers; the thumbnail API is image-only.
  const visual =
    item.mediaType ==="image" && !thumbnailFailed ? (
      <Image
        src={thumbHref}
        onError={() => setThumbnailFailed(true)}
        alt={t("mediaItemCard.thumbnailAlt", { name: item.name })}
        fill
        sizes="(min-width: 1024px) 25vw, (min-width: 640px) 50vw, 100vw"
        unoptimized
        className={coverClass}
      />
    ) : (
      fallback
    );
  // The detail page when there is one; otherwise the file itself, which is not a page.
  const previewHref = sourceHref ?? fileHref;
  const content = (
    <>
      {visual} {typeBadge}
      {item.mediaType ==="image" && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/70 to-transparent" />
      )}
      <div className="absolute bottom-2 right-2 rounded-lg border border-[var(--border)]/10 bg-[color-mix(in_srgb,var(--surface)_40%,#000)] px-2 py-0.5 text-xs text-[var(--text-primary)] backdrop-blur">
        {formatBytes(item.size, { fallback: t("mediaItemCard.unknown") })}
      </div>
    </>
  );
  const ariaLabel = t("mediaItemCard.previewAriaLabel", { name: item.name, type: mediaTypeLabel(item.mediaType, t) });
  // Without a picture there is little to show: on a phone, where cards stand one under the other, the cover is a strip.
  const className = `relative block aspect-[4/3] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface-subtle)] ${item.mediaType === "image" ? "" : "max-sm:aspect-[4/1]"}`;

  if (!previewHref) {
    return (
      <button type="button" disabled className={className} aria-label={ariaLabel}>
        {content}
      </button>
    );
  }

  if (sourceHref) {
    return (
      <Link href={sourceHref} className={className} aria-label={ariaLabel}>
        {content}
      </Link>
    );
  }
  return (
    <a href={previewHref} className={className} aria-label={ariaLabel}>
      {content}
    </a>
  );
}
