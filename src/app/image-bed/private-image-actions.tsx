import { ActionButton } from "@/components/action-button";
import { LinkIcon } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ImageItem } from "./image-bed-types";

export function PrivateImageActions({ image, publishAndCopy }: {
  image: ImageItem;
  publishAndCopy?: (image: ImageItem) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-center gap-1">
      <span className="w-full text-center text-xs text-[var(--text-secondary)]">{t("imageBedPage.copy.private")}</span>
      <ActionButton type="button" variant="ghost" disabled square
        title={t("imageBedPage.copy.private")} aria-label={t("imageBedPage.copy.title.url")}>
        <LinkIcon size={16} aria-hidden />
      </ActionButton>
      {publishAndCopy && (
        <ActionButton type="button" variant="secondary" size="sm" onClick={() => publishAndCopy(image)}>
          {t("imageBedPage.copy.publish")}
        </ActionButton>
      )}
    </div>
  );
}
