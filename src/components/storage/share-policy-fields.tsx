"use client";

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { NumberInput } from "@/components/ui/number-input";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS } from "@/lib/share-link/policy";

/**
 * What a link made in the file picker is allowed to do.
 *
 * The picker used to send only the node, path and name, so every link it made never expired, had no
 * password and no download limit — without a word about it. The same choices as the advanced form are now
 * asked before the links are created, and the default is the short one: 24 hours. "Never expires" is still
 * there, but as something the operator picks.
 */

/** Hours a picker link lives unless the operator chooses otherwise. */
export const SHARE_PICKER_DEFAULT_EXPIRY_HOURS = QUICK_SHARE_DEFAULT_EXPIRY_HOURS;
/** The longest life the API accepts (ten years). */
export const SHARE_MAX_EXPIRY_HOURS = 24 * 3650;
const SHARE_MAX_DOWNLOADS = 2_147_483_647;

export function validDownloadLimit(text: string) {
  const limit = text.trim();
  return !limit || (/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= SHARE_MAX_DOWNLOADS);
}

/** Keep the draft verbatim. Only an empty field means unlimited. */
export function ShareDownloadLimit({ id, value, onChange }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <input
      id={id}
      type="text"
      inputMode="numeric"
      value={value}
      onChange={event => onChange(event.target.value)}
      aria-label={t("sharesPage.create.maxDownloads")}
      aria-invalid={!validDownloadLimit(value)}
      placeholder={t("sharesPage.create.maxDownloadsPlaceholder")}
      data-input
      className={UI_INPUT}
    />
  );
}

export const SHARE_EXPIRY_CHOICES = ["1", "24", "168", "720", "never", "custom"] as const;
export type ShareExpiryChoice = (typeof SHARE_EXPIRY_CHOICES)[number];

export type SharePolicyDraft = {
  expiry: ShareExpiryChoice;
  /** Hours, when `expiry` is "custom". */
  customHours: string;
  password: string;
  maxDownloads: string;
};

export const DEFAULT_SHARE_POLICY: SharePolicyDraft = {
  expiry: String(SHARE_PICKER_DEFAULT_EXPIRY_HOURS) as ShareExpiryChoice,
  customHours: "",
  password: "",
  maxDownloads: "",
};

export type SharePolicyPayload = { expiresInHours?: number; password?: string; maxDownloads?: number };

/**
 * The request fields for a draft, or the translation key of what is wrong with it. A link that never
 * expires simply has no `expiresInHours`; that is only ever the result of choosing "never".
 */
export function sharePolicyPayload(draft: SharePolicyDraft): { ok: true; payload: SharePolicyPayload } | { ok: false; errorKey: string } {
  const payload: SharePolicyPayload = {};
  if (draft.expiry === "custom") {
    const hours = Number(draft.customHours);
    if (!draft.customHours.trim() || !Number.isInteger(hours) || hours < 1 || hours > SHARE_MAX_EXPIRY_HOURS) {
      return { ok: false, errorKey: "sharesPage.picker.customHoursInvalid" };
    }
    payload.expiresInHours = hours;
  } else if (draft.expiry !== "never") {
    payload.expiresInHours = Number(draft.expiry);
  }
  if (draft.password) {
    if (!draft.password.trim()) return { ok: false, errorKey: "sharesPage.picker.passwordBlank" };
    if (draft.password.length > 128) return { ok: false, errorKey: "sharesPage.picker.passwordTooLong" };
    payload.password = draft.password;
  }
  if (!validDownloadLimit(draft.maxDownloads)) return { ok: false, errorKey: "sharesPage.picker.maxDownloadsInvalid" };
  if (draft.maxDownloads.trim()) payload.maxDownloads = Number(draft.maxDownloads);
  return { ok: true, payload };
}

export function SharePolicyFields({
  value,
  onChange,
  disabled,
  idPrefix = "share-picker",
  expiryOnly = false,
}: {
  value: SharePolicyDraft;
  onChange: (next: SharePolicyDraft) => void;
  disabled?: boolean;
  idPrefix?: string;
  /** A link that only shows: nothing is downloaded, so there is no password or limit for it. */
  expiryOnly?: boolean;
}) {
  const { t } = useI18n();
  const [passwordVisible, setPasswordVisible] = useState(false);
  const set = (patch: Partial<SharePolicyDraft>) => onChange({ ...value, ...patch });

  return (
    <fieldset disabled={disabled} className="mt-4 space-y-3 border-t border-[var(--border)] pt-4">
      <legend className="sr-only">{t("sharesPage.picker.policyTitle")}</legend>
      <div>
        <h4 className="ui-title-group">{t("sharesPage.picker.policyTitle")}</h4>
        <p className="mt-1 text-xs text-[var(--text-muted)]">{t("sharesPage.picker.policyHint")}</p>
      </div>
      <div>
        <label className="ui-label mb-1 block" htmlFor={`${idPrefix}-expiry`}>{t("sharesPage.picker.expiry")}</label>
        <select
          id={`${idPrefix}-expiry`}
          value={value.expiry}
          onChange={(event) => {
            const expiry = event.target.value as ShareExpiryChoice;
            // A custom life starts from a number, not from an empty box that reads as zero.
            set(expiry === "custom" ? { expiry, customHours: value.customHours || "72" } : { expiry });
          }}
          data-input
          className={cn(UI_INPUT)}
        >
          {SHARE_EXPIRY_CHOICES.map((choice) => (
            <option key={choice} value={choice}>{t(`sharesPage.picker.expiry.${choice}`)}</option>
          ))}
        </select>
      </div>
      {value.expiry === "custom" ? (
        <div>
          <label className="ui-label mb-1 block" htmlFor={`${idPrefix}-custom-hours`}>{t("sharesPage.picker.customHours")}</label>
          <NumberInput
            id={`${idPrefix}-custom-hours`}
            integer
            min={1}
            max={SHARE_MAX_EXPIRY_HOURS}
            value={Number(value.customHours)}
            onValueChange={(hours) => set({ customHours: hours ? String(hours) : "" })}
            onBlur={(event) => { if (!event.target.value) set({ customHours: "" }); }}
            placeholder="72"
          />
        </div>
      ) : null}
      {value.expiry === "never" ? (
        <Notice tone="warning" compact>{t("sharesPage.picker.neverWarning")}</Notice>
      ) : null}
      {expiryOnly ? null : <><div>
        <label className="ui-label mb-1 block" htmlFor={`${idPrefix}-password`}>{t("sharesPage.create.password")}</label>
        <div className="flex items-center gap-2">
          <input
            id={`${idPrefix}-password`}
            type={passwordVisible ? "text" : "password"}
            autoComplete="new-password"
            maxLength={128}
            value={value.password}
            onChange={(event) => set({ password: event.target.value })}
            placeholder={t("sharesPage.create.passwordPlaceholder")}
            data-input
            className={cn(UI_INPUT)}
          />
          <ActionButton size="xs" variant="ghost" type="button" aria-pressed={passwordVisible} onClick={() => setPasswordVisible(!passwordVisible)}>
            {t(passwordVisible ? "changePassword.hide" : "changePassword.show")}
          </ActionButton>
        </div>
      </div>
      <div>
        <label className="ui-label mb-1 block" htmlFor={`${idPrefix}-max-downloads`}>{t("sharesPage.create.maxDownloads")}</label>
        <ShareDownloadLimit
          id={`${idPrefix}-max-downloads`}
          value={value.maxDownloads}
          onChange={maxDownloads => set({ maxDownloads })}
        />
      </div></>}
    </fieldset>
  );
}
