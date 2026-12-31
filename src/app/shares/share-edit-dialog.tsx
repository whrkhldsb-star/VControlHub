"use client";

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { Dialog } from "@/components/ui/dialog";
import { NumberInput } from "@/components/ui/number-input";
import { FormField, Notice, SegmentedControl } from "@/components/ui-primitives";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { UI_INPUT } from "@/lib/ui/classes";
import { announceShareChange } from "@/components/storage/use-share-results";
import { shareDownloadLimitReached } from "@/lib/share-link/download-accounting";

import { SHARE_EXPIRY_CHOICES, SHARE_MAX_EXPIRY_HOURS, ShareDownloadLimit, validDownloadLimit, type ShareExpiryChoice } from "@/components/storage/share-policy-fields";

export type EditableShare = {
  id: string;
  name: string | null;
  path: string;
  expiresAt: string | null;
  maxDownloads: number | null;
  accessCount: number;
  permissionLevel: string;
  hasPassword: boolean;
};

type PasswordMode = "keep" | "set" | "remove";

export type ShareEditPayload = {
  id: string;
  name?: string | null;
  expiresInHours?: number | null;
  maxDownloads?: number | null;
  password?: string | null;
};

/**
 * The request for what changed in the edit dialog, or the translation key of what is wrong. Only the
 * fields that changed are sent: "keep" leaves the expiry and the password as they are.
 */
export function shareEditPayload(share: EditableShare, draft: {
  name: string;
  expiry: "keep" | ShareExpiryChoice;
  customHours: string;
  maxDownloads: string;
  passwordMode: PasswordMode;
  password: string;
}): { ok: true; payload: ShareEditPayload; changed: boolean } | { ok: false; errorKey: string } {
  const payload: ShareEditPayload = { id: share.id };
  const name = draft.name.trim();
  if (name !== (share.name ?? "").trim()) payload.name = name || null;
  if (draft.expiry === "custom") {
    const hours = Number(draft.customHours);
    if (!draft.customHours.trim() || !Number.isInteger(hours) || hours < 1 || hours > SHARE_MAX_EXPIRY_HOURS) {
      return { ok: false, errorKey: "sharesPage.picker.customHoursInvalid" };
    }
    payload.expiresInHours = hours;
  } else if (draft.expiry === "never") {
    payload.expiresInHours = null;
  } else if (draft.expiry !== "keep") {
    payload.expiresInHours = Number(draft.expiry);
  }
  if (share.permissionLevel !== "preview") {
    const limit = draft.maxDownloads.trim();
    if (limit) {
      const count = Number(limit);
      if (!validDownloadLimit(limit)) return { ok: false, errorKey: "sharesPage.picker.maxDownloadsInvalid" };
      if (count !== share.maxDownloads) payload.maxDownloads = count;
    } else if (share.maxDownloads !== null) {
      payload.maxDownloads = null;
    }
    if (draft.passwordMode === "set") {
      if (!draft.password.trim()) return { ok: false, errorKey: "sharesPage.picker.passwordBlank" };
      if (draft.password.length > 128) return { ok: false, errorKey: "sharesPage.picker.passwordTooLong" };
      payload.password = draft.password;
    } else if (draft.passwordMode === "remove" && share.hasPassword) {
      payload.password = null;
    }
  }
  return { ok: true, payload, changed: Object.keys(payload).length > 1 };
}

/** Change an active link's name, expiry, download limit and password without sending a new link. */
export function ShareEditDialog({ share, onClose, onSaved }: { share: EditableShare; onClose: () => void; onSaved: () => void }) {
  const { t, locale } = useI18n();
  const { addToast } = useToast();
  const preview = share.permissionLevel === "preview";
  const [name, setName] = useState(share.name ?? "");
  const [expiry, setExpiry] = useState<"keep" | ShareExpiryChoice>("keep");
  const [customHours, setCustomHours] = useState("");
  const [maxDownloads, setMaxDownloads] = useState(share.maxDownloads === null ? "" : String(share.maxDownloads));
  const [passwordMode, setPasswordMode] = useState<PasswordMode>("keep");
  const [password, setPassword] = useState("");
  const { run, busyKey, error, setError } = useAsyncAction();
  const saving = busyKey !== null;
  const dirty = name !== (share.name ?? "") || expiry !== "keep" || maxDownloads !== String(share.maxDownloads ?? "") || passwordMode !== "keep";
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onClose });

  const currentExpiry = share.expiresAt ? formatDateTime(share.expiresAt, locale) : t("shares.neverExpires");

  const save = async () => {
    const result = shareEditPayload(share, { name, expiry, customHours, maxDownloads, passwordMode, password });
    if (!result.ok) {
      setError(t(result.errorKey));
      return;
    }
    if (!result.changed) {
      setError(t("sharesPage.edit.unchanged"));
      return;
    }
    await run("save", async () => {
      const saved = await api.patch<{ share: EditableShare }>("/api/share-links", result.payload);
      if (saved.share) announceShareChange(share.id, shareDownloadLimitReached(saved.share) ? undefined : saved.share.expiresAt);
      addToast("success", t("sharesPage.edit.saved"));
      onSaved();
    }, { fallback: t("sharesPage.edit.failed") });
  };

  return (
    <><Dialog
      open
      size="md"
      busy={saving}
      onClose={requestDiscard}
      title={t("sharesPage.edit.title")}
      description={t("sharesPage.edit.description")}
      footer={<>
        <ActionButton variant="secondary" disabled={saving} onClick={requestDiscard}>{t("common.cancel")}</ActionButton>
        <ActionButton type="submit" form={`share-edit-${share.id}`} loading={saving}>
          {saving ? t("sharesPage.edit.saving") : t("sharesPage.edit.save")}
        </ActionButton>
      </>}
    >
      <form
        id={`share-edit-${share.id}`}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {error ? <Notice tone="danger" compact>{error}</Notice> : null}
        <FormField label={t("sharesPage.edit.name")} htmlFor={`share-edit-${share.id}-name`} hint={t("sharesPage.edit.nameHint")}>
          <input
            id={`share-edit-${share.id}-name`}
            value={name}
            maxLength={255}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={share.path.split("/").filter(Boolean).pop() ?? share.path}
            className={UI_INPUT}
          />
        </FormField>
        <FormField label={t("sharesPage.edit.expiry")} htmlFor={`share-edit-${share.id}-expiry`}>
          <select
            id={`share-edit-${share.id}-expiry`}
            value={expiry}
            onChange={(event) => {
              const next = event.currentTarget.value as "keep" | ShareExpiryChoice;
              setExpiry(next);
              if (next === "custom" && !customHours) setCustomHours("72");
            }}
            className={UI_INPUT}
          >
            <option value="keep">{t("sharesPage.edit.expiry.keep", { current: currentExpiry })}</option>
            {SHARE_EXPIRY_CHOICES.map((choice) => (
              <option key={choice} value={choice}>{t(`sharesPage.picker.expiry.${choice}`)}</option>
            ))}
          </select>
        </FormField>
        {expiry === "custom" ? (
          <FormField label={t("sharesPage.picker.customHours")} htmlFor={`share-edit-${share.id}-hours`}>
            <NumberInput
              id={`share-edit-${share.id}-hours`}
              integer
              min={1}
              max={SHARE_MAX_EXPIRY_HOURS}
              value={Number(customHours)}
              onValueChange={(hours) => setCustomHours(hours ? String(hours) : "")}
              onBlur={(event) => { if (!event.target.value) setCustomHours(""); }}
            />
          </FormField>
        ) : null}
        {preview ? (
          <p className="text-xs text-[var(--text-muted)]">{t("sharesPage.edit.previewHint")}</p>
        ) : (
          <>
            <FormField
              label={t("sharesPage.create.maxDownloads")}
              htmlFor={`share-edit-${share.id}-limit`}
              hint={t("sharesPage.edit.maxDownloadsHint", { count: share.accessCount })}
            >
              <ShareDownloadLimit
                id={`share-edit-${share.id}-limit`}
                value={maxDownloads}
                onChange={setMaxDownloads}
              />
            </FormField>
            <div className="grid gap-1.5">
              <span className="ui-label">{t("sharesPage.create.password")}</span>
              <SegmentedControl
                ariaLabel={t("sharesPage.create.password")}
                value={passwordMode}
                onChange={(next) => { setPasswordMode(next); if (next !== "set") setPassword(""); }}
                options={[
                  { value: "keep" as const, label: t(share.hasPassword ? "sharesPage.edit.password.keep" : "sharesPage.edit.password.none") },
                  { value: "set" as const, label: t("sharesPage.edit.password.set") },
                  ...(share.hasPassword ? [{ value: "remove" as const, label: t("sharesPage.edit.password.remove") }] : []),
                ]}
              />
              {passwordMode === "set" ? (
                <input
                  aria-label={t("sharesPage.edit.password.set")}
                  type="password"
                  autoComplete="new-password"
                  maxLength={128}
                  value={password}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                  placeholder={t("sharesPage.create.passwordPlaceholder")}
                  className={UI_INPUT}
                />
              ) : null}
              {share.hasPassword || passwordMode === "set" ? (
                <p className="text-xs text-[var(--text-muted)]">{t("sharesPage.edit.passwordHint")}</p>
              ) : null}
            </div>
          </>
        )}
      </form>
    </Dialog>{discardDialog}</>
  );
}
