"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { Music2 } from "@/components/icons";
import { videoLabels } from "./video-labels";
import { VideoPlayer } from "./video-player";

export function MediaPreviewClient({
  href,
  name,
  mimeType,
  driver,
}: {
  href: string;
  name: string;
  mimeType: string;
  driver: string;
}) {
  const { t } = useI18n();
  const isVideo = mimeType.startsWith("video/");
  const isAudio = mimeType.startsWith("audio/");

  return (
    <div className="flex flex-col items-center gap-4">
      {isVideo ? (
        <VideoPlayer key={href} href={href} name={name} labels={videoLabels(t)} />
      ) : isAudio ? (
        <div className="flex flex-col items-center gap-4 py-8">
          <Music2 size={64} aria-hidden="true" />
          <span className="text-lg text-[var(--text-secondary)]">{name}</span>
          <audio src={href} controls className="w-full max-w-lg" autoPlay>
            {t("mediaPreview.audioUnsupported")}
          </audio>
        </div>
      ) : null}

      {findStorageDriverCapabilities(driver)?.serverBinding === "ssh" ? (
        <span className="text-xs text-[var(--text-muted)]">{t("mediaPreview.sftpNote")}</span>
      ) : null}
    </div>
  );
}
