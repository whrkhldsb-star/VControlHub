"use client";

import { useId, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { CheckboxField, FormField, Notice } from "@/components/ui-primitives";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { parseTagInput } from "./file-entry-utils";

type EntryPreference = { items: Array<{ favorite: boolean; tags: string[] }> };

/**
 * Favorite and tags of one file, from its row's star and from its actions menu. Mount it while it is open:
 * it reads what is saved each time, and Save stays off until that is known.
 */
export function FilePreferencesDialog({ fileEntryId, name, favorite: knownFavorite, onClose, onSaved, onFavoriteKnown }: {
  fileEntryId: string;
  /** The file's name under the title, where the dialog was opened away from its row. */
  name?: string;
  /** What the list already knows, shown until the saved state arrives. */
  favorite: boolean;
  onClose: () => void;
  onSaved?: () => void;
  /** The saved favorite state, each time it is read or written (a star that shows it). */
  onFavoriteKnown?: (favorite: boolean) => void;
}) {
  const { t } = useI18n();
  const formId = useId();
  const [favorite, setFavorite] = useState(knownFavorite);
  const [tags, setTags] = useState("");
  const saved = useApiResource<EntryPreference>({
    key: fileEntryId,
    fetcher: (signal) => api.get<EntryPreference>("/api/files/preferences", { params: { mode: "entry", fileEntryId }, signal }),
    errorFallback: t("filePreferences.failed"),
    onSuccess: (page) => {
      setFavorite(page.items[0]?.favorite ?? false);
      setTags(page.items[0]?.tags.join(", ") ?? "");
      onFavoriteKnown?.(page.items[0]?.favorite ?? false);
    },
  });
  const { run, busyKey, error: saveError } = useAsyncAction();
  const busy = busyKey !== null;
  const loaded = saved.data !== null;
  const error = saveError ?? saved.error;

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={t("filePreferences.edit")}
      description={name ? <span className="break-all">{name}</span> : undefined}
      footer={<>
        <ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("common.cancel")}</ActionButton>
        <ActionButton type="submit" form={formId} loading={busy} disabled={!loaded}>{t("common.save")}</ActionButton>
      </>}
    >
      {error ? (
        <Notice tone="danger" className="mb-4" action={saved.error ? { label: t("storageUpload.retry"), onClick: () => void saved.reload() } : undefined}>{error}</Notice>
      ) : null}
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || !loaded) return;
          void run("save", async () => {
            await api.patch("/api/files/preferences", { fileEntryId, favorite, tags: parseTagInput(tags) });
            window.dispatchEvent(new Event("file-preferences-changed"));
            onFavoriteKnown?.(favorite);
            onClose();
            onSaved?.();
          }, { fallback: t("filePreferences.failed") });
        }}
      >
        <CheckboxField label={t("filePreferences.favorite")} checked={favorite} disabled={busy || !loaded}
          onChange={(event) => setFavorite(event.currentTarget.checked)} />
        <FormField label={t("filePreferences.tags")} htmlFor={`${formId}-tags`} hint={t("filesPage.drive.tagsHint")}>
          <input
            id={`${formId}-tags`}
            className={UI_INPUT}
            value={tags}
            disabled={busy || !loaded}
            maxLength={406}
            placeholder={t("filePreferences.tagsPlaceholder")}
            onChange={(event) => setTags(event.currentTarget.value)}
          />
        </FormField>
      </form>
    </Dialog>
  );
}
