import type { TFn } from "@/lib/i18n/core";

// Public shares receive these strings from the page without loading the signed-in catalog.
export function videoLabels(t: TFn) {
  return {
    quality: t("mediaPreview.quality"),
    original: t("mediaPreview.original"),
    hd: t("mediaPreview.hd"),
    low: t("mediaPreview.low"),
    switching: t("mediaPreview.switching"),
    fallback: t("mediaPreview.fallback"),
    failed: t("mediaPreview.playbackFailed"),
    resume: t("mediaPreview.resume"),
    unsupported: t("mediaPreview.videoUnsupported"),
  };
}
