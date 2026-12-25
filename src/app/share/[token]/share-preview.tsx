import { Eye } from "@/components/icons";
import type { SharePreviewKind } from "@/lib/share-link/preview";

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
  openLabel,
  className,
}: {
  href: string;
  name: string;
  kind: SharePreviewKind;
  openLabel: string;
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
      <video src={href} controls controlsList="nodownload" preload="metadata" className={`max-h-[70vh] w-full rounded-lg bg-black sm:max-h-[50vh] ${className ?? ""}`}>
        <track kind="captions" />
      </video>
    );
  }
  if (kind === "audio") {
    return <audio src={href} controls controlsList="nodownload" preload="metadata" className={`w-full ${className ?? ""}`} />;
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
      {openLabel}
    </a>
  );
}
