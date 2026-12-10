"use client";

/**
 * Image-URL list + file attachment thumbnails shown above the input
 * area, plus the optional "paste an image URL" input that's only
 * rendered when the active conversation has vision enabled.
 *
 * Extracted from ai-client.tsx in R31.
 */
import Image from "next/image";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { Video, Music2, File, X } from "@/components/icons";
import type { FileAttachment } from "./ai-types";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { isImeComposition } from "@/lib/ui/keyboard";

type Props = {
  enableVision: boolean;
  imageUrls: string[];
  setImageUrls: Dispatch<SetStateAction<string[]>>;
  imageUrlInput: string;
  setImageUrlInput: Dispatch<SetStateAction<string>>;
  fileAttachments: FileAttachment[];
  setFileAttachments: Dispatch<SetStateAction<FileAttachment[]>>;
};

/**
 * One preview tile: `children` renders the 48×48 thumbnail (image or
 * file-type icon block); the hover-reveal remove button is shared by the
 * image-URL and file-attachment lists.
 */
function AttachmentThumb({
  removeLabel,
  onRemove,
  children,
}: {
  removeLabel: string;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <div className="relative group">
      {children}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="absolute -top-1 -right-1 w-7 h-7 rounded-full border border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)] text-sm flex items-center justify-center opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

export function AiAttachmentsPreview({
  enableVision,
  imageUrls,
  setImageUrls,
  imageUrlInput,
  setImageUrlInput,
  fileAttachments,
  setFileAttachments,
}: Props) {
  const { t } = useI18n();
  const hasAnyPreview =
    fileAttachments.length > 0 || (enableVision && imageUrls.length > 0);
  return (
    <>
      {hasAnyPreview && (
        // Bounded: many attachments scroll here instead of squeezing the transcript out of a phone screen.
        <div data-ai-attachments="" className="max-h-32 shrink-0 overflow-y-auto border-t border-[var(--border)] bg-[var(--surface-subtle)] px-3 pb-1.5 sm:px-4">
          <div className="flex flex-wrap gap-2 py-2">
            {imageUrls.map((url, i) => (
              <AttachmentThumb
                key={`url-${i}`}
                removeLabel={t("aiPage.removeAttachmentAria")}
                onRemove={() => setImageUrls((prev) => prev.filter((_, j) => j !== i))}
              >
                <Image
                  src={url}
                  alt=""
                  width={48}
                  height={48}
                  loading="lazy"
                  unoptimized
                  className="w-12 h-12 rounded object-cover border border-[var(--border)]"
                />
              </AttachmentThumb>
            ))}
            {fileAttachments.map((file, i) => (
              <AttachmentThumb
                key={`file-${i}`}
                removeLabel={t("aiPage.removeAttachmentAria")}
                onRemove={() => setFileAttachments((prev) => prev.filter((_, j) => j !== i))}
              >
                {file.type === "image" && file.preview ? (
                  <Image
                    src={file.preview}
                    alt={file.name}
                    width={48}
                    height={48}
                    loading="lazy"
                    unoptimized
                    className="w-12 h-12 rounded object-cover border border-[var(--border)]"
                  />
                ) : (
                  <div className="w-12 h-12 rounded border border-[var(--input-border)] bg-[var(--input-bg)] flex flex-col items-center justify-center">
                    {file.mimeType.startsWith("video/") ? (
                      <span className="text-base" title={t("aiPage.videoFileTitle")}>
                        <Video size={16} aria-hidden="true" />
                      </span>
                    ) : file.mimeType.startsWith("audio/") ? (
                      <span className="text-base" title={t("aiPage.audioFileTitle")}>
                        <Music2 size={16} aria-hidden="true" />
                      </span>
                    ) : file.mimeType === "application/pdf" ||
                      file.mimeType.includes("officedocument") ? (
                      <span
                        className="text-base"
                        title={t("aiPage.documentFileTitle")}
                      >
                        <File size={16} aria-hidden="true" />
                      </span>
                    ) : (
                      <svg
                        className="w-4 h-4 text-[var(--text-muted)]"
                        fill="none"
                        stroke="currentColor"
                        width="24" height="24" viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={1.5}
                          d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                        />
                      </svg>
                    )}
                    <span className="text-[7px] text-[var(--text-muted)] truncate max-w-[44px] mt-0.5">
                      {file.name}
                    </span>
                  </div>
                )}
              </AttachmentThumb>
            ))}
          </div>
        </div>
      )}

      {enableVision && (
        <div className="shrink-0 px-3 pb-1 sm:px-4">
          <div className="flex gap-2">
            <input
              value={imageUrlInput}
              aria-label={t("aiPage.imageUrlAria")}
              onChange={(e) => setImageUrlInput(e.target.value)}
              placeholder={t("aiPage.imageUrlPlaceholder")}
              className={cn(UI_INPUT, "flex-1 text-xs")}
              onKeyDown={(e) => {
                if (isImeComposition(e) || e.key !== "Enter") return;
                const raw = imageUrlInput.trim();
                if (!raw) return;
                let ok = false;
                try {
                  const u = new URL(raw);
                  ok = u.protocol === "http:" || u.protocol === "https:";
                } catch {
                  ok = false;
                }
                if (!ok) return;
                setImageUrls((prev) => (prev.includes(raw) ? prev : [...prev, raw]));
                setImageUrlInput("");
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
