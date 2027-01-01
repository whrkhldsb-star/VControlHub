import { ArrowLeft, Eye } from "@/components/icons";
import { videoLabels } from "@/components/media/video-labels";
import { VideoPlayer } from "@/components/media/video-player";
import { t, type Locale } from "@/lib/i18n/translations";
import type { SharePreviewKind } from "@/lib/share-link/preview";

export function isPlayable(kind: SharePreviewKind | null): kind is "audio" | "video" {
  return kind === "audio" || kind === "video";
}

/** A sandboxed media document loses the unlock and view cookies on its range requests. Keep the player on the share origin. */
export function SharePlayer({ name, kind, href, back, locale }: {
  name: string;
  kind: "audio" | "video";
  href: string;
  back: string;
  locale: Locale;
}) {
  return (
    <div className="grid min-h-screen place-items-center bg-[var(--page-bg)] px-4 py-12 text-[var(--text-primary)]">
      <div className="w-full min-w-0 max-w-3xl space-y-4">
        <a href={back} className="inline-flex items-center gap-2 text-sm text-[var(--accent)]">
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          {t("sharePage.backToShare", locale)}
        </a>
        <h1 className="ui-title-page break-all">{name}</h1>
        <SharePreview href={href} name={name} kind={kind} locale={locale} />
      </div>
    </div>
  );
}

/**
 * The file of a link, shown in the page: of a preview-only one whatever the browser can show, of one that may be
 * downloaded a picture, a video or a sound. Those play in the page's own elements; a PDF or a text opens in the
 * browser's viewer in a new tab, inline — the response refuses to be framed. The page only ever asks for
 * `?inline=1`, which is all a preview-only link serves.
 */
export function SharePreview({
  href,
  name,
  kind,
  locale,
  className,
}: {
  href: string;
  name: string;
  kind: SharePreviewKind;
  locale: Locale;
  className?: string;
}) {
  if (kind === "image") {
    return (
      <div data-inset className={`grid place-items-center overflow-hidden p-2 ${className ?? ""}`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- served by the share route, not an optimisable asset */}
        <img src={href} alt={name} loading="lazy" decoding="async" className="max-h-[70vh] max-w-full rounded-md object-contain sm:max-h-[50vh]" />
      </div>
    );
  }
  if (kind === "video") {
    return (
      <VideoPlayer key={href} href={href} name={name} labels={videoLabels(key => t(key, locale))} shared className={className} />
    );
  }
  if (kind === "audio") {
    return <audio src={href} aria-label={name} controls controlsList="nodownload" preload="metadata" className={`w-full ${className ?? ""}`} />;
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      data-action-button=""
      data-size="lg"
      data-variant="primary"
      className={`flex items-center justify-center gap-2 ${className ?? ""}`}
    >
      <Eye aria-hidden="true" className="h-4 w-4" />
      {t("sharePage.openPreview", locale)}
    </a>
  );
}
