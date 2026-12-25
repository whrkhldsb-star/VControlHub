"use client";

import { useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { CheckboxField, FormField, Notice } from "@/components/ui-primitives";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import {
  ANNOUNCEMENT_MAX,
  DESCRIPTION_MAX,
  PUBLIC_ACCENTS,
  PUBLIC_METRIC_CATEGORIES,
  PUBLIC_REFRESH_SECONDS,
  TITLE_MAX,
  type PublicSiteConfig,
} from "@/lib/public-status/site-config";
import { UI_INPUT } from "@/lib/ui/classes";
import { ACCENT_VARS } from "@/components/public-status/accent";
import { errorText, SwitchRow, type T } from "./public-status-admin-parts";

/* ── Site settings ─────────────────────────────────────────────── */

export function SiteSettings({ initial, saved, onSaved, t }: {
  initial: PublicSiteConfig;
  /** What the server holds now: the link to the public page follows it, not the draft and not the first render. */
  saved: PublicSiteConfig;
  onSaved: (site: PublicSiteConfig) => void;
  t: T;
}) {
  const { addToast } = useToast();
  const [site, setSite] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof PublicSiteConfig>(key: K, value: PublicSiteConfig[K]) => setSite((prev) => ({ ...prev, [key]: value }));

  const save = async () => {
    setSaving(true);
    setError(null);
    const submitted = {
      enabled: site.enabled,
      title: site.title,
      description: site.description,
      announcement: site.announcement,
      defaultView: site.defaultView,
      refreshSeconds: site.refreshSeconds,
      accent: site.accent,
      metrics: site.metrics,
      showPlatformStatus: site.showPlatformStatus,
    };
    try {
      const result = await api.put<{ site: PublicSiteConfig }>("/api/admin/public-status/site", submitted);
      // The fields stay editable while saving: take the server's
      // normalised copy only if nothing was typed since, or the newer
      // draft would be replaced by what was just saved.
      setSite((current) => (Object.keys(submitted) as Array<keyof typeof submitted>).every((key) => JSON.stringify(current[key]) === JSON.stringify(submitted[key])) ? result.site : current);
      onSaved(result.site);
      addToast("success", t("publicStatusAdmin.site.saved"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section data-card className="flex flex-col gap-4 p-5" aria-labelledby="site-settings-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="site-settings-title" className="ui-title-section">{t("publicStatusAdmin.site.title")}</h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.site.desc")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <ButtonLink href="/status?preview=1" variant="outline" size="sm">{t("publicStatusAdmin.previewAsGuest")}</ButtonLink>
          {saved.enabled ? <ButtonLink href="/status" variant="ghost" size="sm" external>{t("publicStatusAdmin.openPublic")}</ButtonLink> : null}
        </div>
      </div>
      <SwitchRow checked={site.enabled} onChange={(value) => set("enabled", value)} label={t("publicStatusAdmin.site.enabled")} />
      {site.enabled ? null : <p className="text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.site.disabledHint")}</p>}
      <div className="grid gap-4 md:grid-cols-2">
        <FormField label={t("publicStatusAdmin.site.titleField")} htmlFor="ps-title" hint={t("publicStatusAdmin.site.titleHint")}>
          <input id="ps-title" className={UI_INPUT} maxLength={TITLE_MAX} value={site.title ?? ""} onChange={(e) => set("title", e.target.value || null)} />
        </FormField>
        <FormField label={t("publicStatusAdmin.site.defaultView")} htmlFor="ps-view">
          <select id="ps-view" className={UI_INPUT} value={site.defaultView} onChange={(e) => set("defaultView", e.target.value === "table" ? "table" : "cards")}>
            <option value="cards">{t("publicStatus.view.cards")}</option>
            <option value="table">{t("publicStatus.view.table")}</option>
          </select>
        </FormField>
        <FormField label={t("publicStatusAdmin.site.descriptionField")} htmlFor="ps-desc" hint={t("publicStatusAdmin.site.plainText")}>
          <textarea id="ps-desc" className={UI_INPUT} rows={3} maxLength={DESCRIPTION_MAX} value={site.description ?? ""} onChange={(e) => set("description", e.target.value || null)} />
        </FormField>
        <FormField label={t("publicStatusAdmin.site.announcement")} htmlFor="ps-ann" hint={t("publicStatusAdmin.site.plainText")}>
          <textarea id="ps-ann" className={UI_INPUT} rows={3} maxLength={ANNOUNCEMENT_MAX} value={site.announcement ?? ""} onChange={(e) => set("announcement", e.target.value || null)} />
        </FormField>
        <FormField label={t("publicStatusAdmin.site.refresh")} htmlFor="ps-refresh" hint={t("publicStatusAdmin.site.refreshHint")}>
          <select id="ps-refresh" className={UI_INPUT} value={site.refreshSeconds} onChange={(e) => set("refreshSeconds", Number(e.target.value) as PublicSiteConfig["refreshSeconds"])}>
            {PUBLIC_REFRESH_SECONDS.map((seconds) => (
              <option key={seconds} value={seconds}>{t("publicStatusAdmin.site.seconds", { seconds })}</option>
            ))}
          </select>
        </FormField>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">{t("publicStatusAdmin.site.accent")}</legend>
          <div className="flex flex-wrap gap-2">
            {PUBLIC_ACCENTS.map((accent) => (
              <label key={accent} className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border)] px-2 py-1 text-xs has-[:checked]:border-[var(--accent)]">
                <input type="radio" name="ps-accent" value={accent} checked={site.accent === accent} onChange={() => set("accent", accent)} />
                <span aria-hidden className="inline-block h-3 w-3 rounded-full" style={{ background: ACCENT_VARS[accent] }} />
                {t(`publicStatusAdmin.accent.${accent}`)}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <fieldset>
        <legend className="mb-2 text-sm font-medium">{t("publicStatusAdmin.site.metrics")}</legend>
        <p className="mb-2 text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.site.metricsHint")}</p>
        <p className="mb-2 text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.site.newCategoriesHint")}</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {PUBLIC_METRIC_CATEGORIES.map((category) => (
            <CheckboxField
              key={category}
              label={t(`publicStatusAdmin.metric.${category}`)}
              checked={site.metrics.includes(category)}
              onChange={(e) =>
                set("metrics", e.target.checked ? [...site.metrics, category] : site.metrics.filter((item) => item !== category))
              }
            />
          ))}
        </div>
      </fieldset>
      <SwitchRow checked={site.showPlatformStatus} onChange={(value) => set("showPlatformStatus", value)} label={t("publicStatusAdmin.site.showPlatform")} />
      <p className="text-xs text-[var(--text-muted)]">{t("publicStatusAdmin.site.themeHint")}</p>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <div>
        <ActionButton onClick={save} loading={saving}>{t("publicStatusAdmin.save")}</ActionButton>
      </div>
    </section>
  );
}

