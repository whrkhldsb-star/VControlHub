"use client";

import { useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { APP_TIME_ZONE, isoToAppDateTimeLocal, zonedDateTimeToIso } from "@/lib/datetime/time-zone";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { CheckboxField, FormField, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";

interface Announcement {
  id: string;
  title: string;
  body: string;
  level: string;
  pinned: boolean;
  published?: boolean;
  startsAt: string;
  expiresAt: string | null;
}

export function AnnouncementEditModal({
  announcement,
  onClose,
  onSaved,
}: {
  announcement: Announcement;
  onClose: () => void;
  onSaved: (updated: Announcement) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(announcement.title);
  const [content, setContent] = useState(announcement.body);
  const [level, setLevel] = useState(announcement.level);
  const [pinned, setPinned] = useState(announcement.pinned);
  // Publication state and validity window are editable too: taking an
  // announcement offline or extending it used to mean delete and re-create.
  const [published, setPublished] = useState(announcement.published !== false);
  const [startsAt, setStartsAt] = useState(isoToAppDateTimeLocal(announcement.startsAt));
  const [expiresAt, setExpiresAt] = useState(isoToAppDateTimeLocal(announcement.expiresAt));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const savingRef = useRef(false);
  const dirty =
    title !== announcement.title ||
    content !== announcement.body ||
    level !== announcement.level ||
    pinned !== announcement.pinned ||
    published !== (announcement.published !== false) ||
    startsAt !== isoToAppDateTimeLocal(announcement.startsAt) ||
    expiresAt !== isoToAppDateTimeLocal(announcement.expiresAt);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
    dirty,
    onDiscard: onClose,
  });

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const data = await api.patch<{ announcement: Announcement }>("/api/announcements", {
        id: announcement.id, title, content, type: level, pinned, published,
        ...(startsAt && startsAt !== isoToAppDateTimeLocal(announcement.startsAt) ? { startsAt: zonedDateTimeToIso(startsAt) } : {}),
        ...(expiresAt !== isoToAppDateTimeLocal(announcement.expiresAt) ? { expiresAt: expiresAt ? zonedDateTimeToIso(expiresAt) : null } : {}),
      });
      onSaved(data.announcement);
      onClose();
    } catch (e: unknown) {
      setError(getErrorMessage(e, t("announcementsPage.edit.failFallback")));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      size="lg"
      open
      onClose={requestDiscard}
      closeOnBackdrop={false}
      busy={saving}
      title={t("announcementsPage.edit.title")}
      footer={<>
        <ActionButton type="button" variant="secondary" onClick={requestDiscard}>
          {t("common.cancel")}
        </ActionButton>
        <ActionButton type="button" onClick={handleSave} loading={saving} disabled={!title.trim() || !content.trim()}>
          {saving ? t("announcementsPage.edit.saving") : t("announcementsPage.edit.submit")}
        </ActionButton>
      </>}
    >
      <div className="space-y-4">
        {error ? <Notice tone="danger" compact>{error}</Notice> : null}
        <FormField label={t("announcementsPage.edit.titleLabel")} htmlFor="announcementTitle">
          <input id="announcementTitle" value={title} onChange={(e) => setTitle(e.target.value)} className={UI_INPUT} />
        </FormField>
        <FormField label={t("common.level")} htmlFor="announcementLevel">
          <select id="announcementLevel" value={level} onChange={(e) => setLevel(e.target.value)} className={UI_INPUT}>
            <option value="info">{t("announcementsPage.level.info")}</option>
            <option value="warning">{t("announcementsPage.level.warning")}</option>
            <option value="urgent">{t("announcementsPage.level.urgent")}</option>
          </select>
        </FormField>
        <FormField label={t("announcementsPage.edit.content")} htmlFor="announcementContent">
          <textarea id="announcementContent" value={content} onChange={(e) => setContent(e.target.value)} rows={5} className={UI_INPUT} />
        </FormField>
        <CheckboxField label={t("common.pinned")} checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
        <CheckboxField label={t("announcementsPage.edit.published")} checked={published} onChange={(e) => setPublished(e.target.checked)} />
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label={t("announcementsPage.edit.startsAt")} htmlFor="announcementStartsAt" hint={t("common.inTimeZone", { zone: APP_TIME_ZONE })}>
            <input id="announcementStartsAt" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} className={UI_INPUT} />
          </FormField>
          <FormField label={t("announcementsPage.edit.expiresAt")} htmlFor="announcementExpiresAt" hint={t("common.inTimeZone", { zone: APP_TIME_ZONE })}>
            <input id="announcementExpiresAt" type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} className={UI_INPUT} />
          </FormField>
        </div>
      </div>
      {discardDialog}
    </Dialog>
  );
}
