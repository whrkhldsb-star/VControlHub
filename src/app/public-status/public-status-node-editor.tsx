"use client";

/** One server's publication on the status board: its public name, place, tags and switches. */

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { AdminNodeRow } from "@/lib/public-status/nodes-admin";
import { COMMON_COUNTRY_CODES, countryName, normalizeCountryCode } from "@/lib/public-status/region-flag";
import { UI_INPUT } from "@/lib/ui/classes";
import { CountryFlag } from "@/components/public-status/country-flag";
import { errorText, SwitchRow, type T } from "./public-status-admin-parts";

export type EditState = {
  row: AdminNodeRow;
  displayName: string;
  groupName: string;
  region: string;
  countryCode: string;
  tags: string;
  sortOrder: string;
  note: string;
  maintenance: boolean;
  published: boolean;
};

export function editStateFor(row: AdminNodeRow): EditState {
  const p = row.publication;
  return {
    row,
    // Deliberately empty for a new entry: never prefilled from the internal name.
    displayName: p?.displayName ?? "",
    groupName: p?.groupName ?? "",
    region: p?.region ?? "",
    countryCode: p?.countryCode ?? "",
    tags: p?.tags.join(", ") ?? "",
    sortOrder: String(p?.sortOrder ?? 0),
    note: p?.note ?? "",
    maintenance: p?.maintenance ?? false,
    published: p?.published ?? false,
  };
}

export function publicationBadge(row: AdminNodeRow, t: T) {
  const p = row.publication;
  if (!p || !p.published) return <StatusBadge tone="neutral">{t("publicStatusAdmin.state.private")}</StatusBadge>;
  if (p.hiddenReason) return <StatusBadge tone="warning">{t(`publicStatusAdmin.hidden.${p.hiddenReason}`)}</StatusBadge>;
  if (p.maintenance) return <StatusBadge tone="info">{t("publicStatusAdmin.state.maintenance")}</StatusBadge>;
  return <StatusBadge tone="success">{t("publicStatusAdmin.state.published")}</StatusBadge>;
}

export function EditDialog({ state, onClose, onSaved, metrics, t }: { state: EditState; onClose: () => void; onSaved: (state: EditState) => void; metrics: string[]; t: T }) {
  const [form, setForm] = useState(state);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tags = form.tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.put(`/api/admin/public-status/nodes/${encodeURIComponent(form.row.serverId)}`, {
        expectedTeamId: form.row.teamId,
        displayName: form.displayName,
        groupName: form.groupName || null,
        region: form.region || null,
        countryCode: form.countryCode.trim() || null,
        tags,
        sortOrder: Number.parseInt(form.sortOrder, 10) || 0,
        note: form.note || null,
        maintenance: form.maintenance,
        published: form.published,
      });
      onSaved(state);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };
  const field = (key: keyof EditState) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm((prev) => ({ ...prev, [key]: event.target.value }));
  const ownerChanged = form.row.publication?.hiddenReason === "owner_changed";
  const { locale } = useI18n();
  const country = normalizeCountryCode(form.countryCode);
  const countryInvalid = form.countryCode.trim() !== "" && !country;
  return (
    <Dialog
      open
      onClose={onClose}
      busy={saving}
      size="xl"
      title={t("publicStatusAdmin.edit.title")}
      description={t("publicStatusAdmin.edit.internal", { name: form.row.serverName })}
      footer={
        <>
          {/* As the dialog's own close: not while the save is pending (its
              answer would then close or reset another node's dialog). */}
          <ActionButton variant="secondary" onClick={onClose} disabled={saving}>{t("publicStatusAdmin.cancel")}</ActionButton>
          <ActionButton onClick={save} loading={saving} disabled={!form.displayName.trim() || countryInvalid}>{t("publicStatusAdmin.save")}</ActionButton>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-3">
          <FormField label={t("publicStatusAdmin.edit.displayName")} htmlFor="pn-name" hint={t("publicStatusAdmin.edit.displayNameHint")}>
            <input id="pn-name" className={UI_INPUT} maxLength={60} required value={form.displayName} onChange={field("displayName")} />
          </FormField>
          <FormField label={t("publicStatusAdmin.edit.group")} htmlFor="pn-group">
            <input id="pn-group" className={UI_INPUT} maxLength={40} value={form.groupName} onChange={field("groupName")} />
          </FormField>
          <FormField label={t("publicStatusAdmin.edit.region")} htmlFor="pn-region" hint={t("publicStatusAdmin.edit.regionHint")}>
            <input id="pn-region" className={UI_INPUT} maxLength={40} value={form.region} onChange={field("region")} />
          </FormField>
          <FormField
            label={t("publicStatusAdmin.edit.country")}
            htmlFor="pn-country"
            hint={countryInvalid ? undefined : t("publicStatusAdmin.edit.countryHint")}
            error={countryInvalid ? t("publicStatusAdmin.edit.countryInvalid") : undefined}
          >
            <div className="flex items-center gap-2">
              <input
                id="pn-country"
                className={UI_INPUT}
                maxLength={2}
                autoCapitalize="characters"
                spellCheck={false}
                list="pn-country-list"
                value={form.countryCode}
                onChange={(event) => setForm((prev) => ({ ...prev, countryCode: event.target.value.toUpperCase() }))}
                aria-invalid={countryInvalid || undefined}
              />
              <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-sm text-[var(--text-secondary)]">
                <CountryFlag code={country} locale={locale} className="text-xl" />
                {country ? <span className="truncate">{countryName(country, locale)}</span> : null}
              </span>
            </div>
            <datalist id="pn-country-list">
              {COMMON_COUNTRY_CODES.map((code) => <option key={code} value={code}>{countryName(code, locale)}</option>)}
            </datalist>
          </FormField>
          <FormField label={t("publicStatusAdmin.edit.tags")} htmlFor="pn-tags" hint={t("publicStatusAdmin.edit.tagsHint")}>
            <input id="pn-tags" className={UI_INPUT} value={form.tags} onChange={field("tags")} />
          </FormField>
          <FormField label={t("publicStatusAdmin.edit.sortOrder")} htmlFor="pn-sort" hint={t("publicStatusAdmin.edit.sortOrderHint")}>
            <input id="pn-sort" className={UI_INPUT} type="number" min={-100000} max={100000} value={form.sortOrder} onChange={field("sortOrder")} />
          </FormField>
          <FormField label={t("publicStatusAdmin.edit.note")} htmlFor="pn-note" hint={t("publicStatusAdmin.site.plainText")}>
            <textarea id="pn-note" className={UI_INPUT} rows={2} maxLength={280} value={form.note} onChange={field("note")} />
          </FormField>
          <SwitchRow checked={form.maintenance} onChange={(value) => setForm((prev) => ({ ...prev, maintenance: value }))} label={t("publicStatusAdmin.edit.maintenance")} />
          <SwitchRow checked={form.published} onChange={(value) => setForm((prev) => ({ ...prev, published: value }))} label={t("publicStatusAdmin.edit.published")} />
          {ownerChanged && form.published ? <Notice tone="warning">{t("publicStatusAdmin.edit.ownerChanged", { customer: form.row.customerName ?? "—" })}</Notice> : null}
        </div>
        <aside data-inset className="p-3 text-sm" aria-labelledby="pn-preview-title">
          <h3 id="pn-preview-title" className="ui-title-group">{t("publicStatusAdmin.preview.title")}</h3>
          <p className="mt-1 text-xs text-[var(--text-muted)]">{form.published ? t("publicStatusAdmin.preview.willShow") : t("publicStatusAdmin.preview.private")}</p>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.edit.displayName")}</dt>
            <dd className="break-words">{form.displayName.trim() || <span className="text-[var(--danger)]">{t("publicStatusAdmin.preview.nameMissing")}</span>}</dd>
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.edit.group")}</dt>
            <dd>{form.groupName.trim() || "—"}</dd>
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.edit.region")}</dt>
            <dd className="flex items-center gap-1.5">
              <CountryFlag code={country} locale={locale} />
              <span>{form.region.trim() || (country ? countryName(country, locale) : "—")}</span>
            </dd>
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.edit.tags")}</dt>
            <dd>{tags.length ? tags.join(" · ") : "—"}</dd>
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.edit.note")}</dt>
            <dd className="whitespace-pre-line break-words">{form.note.trim() || "—"}</dd>
            <dt className="text-[var(--text-muted)]">{t("publicStatusAdmin.preview.metrics")}</dt>
            <dd>{metrics.length ? metrics.map((m) => t(`publicStatusAdmin.metric.${m}`)).join(t("common.listSeparator")) : "—"}</dd>
          </dl>
          <p className="mt-3 text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.preview.never")}</p>
        </aside>
      </div>
      {error ? <Notice tone="danger" className="mt-3">{error}</Notice> : null}
    </Dialog>
  );
}

