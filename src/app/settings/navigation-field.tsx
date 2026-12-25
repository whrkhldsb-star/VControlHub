"use client";

import { useId } from "react";
import { navGroups } from "@/components/nav-items";
import { FormField } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { hiddenNavigationPages, OPTIONAL_NAV_PAGES } from "@/lib/settings/navigation";

// Offer the full installation catalogue, including pages already hidden from the administrator's sidebar.
const groups = navGroups
  .map((group) => ({ ...group, items: group.items.filter(({ href }) => OPTIONAL_NAV_PAGES.has(href)) }))
  .filter((group) => group.items.length > 0);

export function NavigationField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const id = useId();
  const hidden = hiddenNavigationPages(value);

  function setShown(href: string, shown: boolean) {
    const next = shown ? hidden.filter((page) => page !== href) : [...hidden, href];
    onChange(hiddenNavigationPages(next).join(","));
  }

  return (
    <div className="min-w-0 space-y-4 md:col-span-2">
      {groups.map((group) => (
        <fieldset key={group.id} className="min-w-0">
          <legend className="ui-title-caption mb-1 w-full border-b border-[var(--border-subtle)] pb-1.5">
            {t(group.labelKey)}
          </legend>
          <div className="grid gap-x-5 sm:grid-cols-2 xl:grid-cols-3">
            {group.items.map((item) => {
              const controlId = `${id}-${item.href.slice(1)}`;
              const page = t(item.labelKey);
              return (
                <FormField
                  key={item.href}
                  htmlFor={controlId}
                  className="relative min-h-11 rounded-md px-2 py-2 hover:bg-[var(--surface-hover)]"
                  label={
                    <span className="flex cursor-pointer items-center gap-2 after:absolute after:inset-0">
                      <span aria-hidden className="shrink-0 text-[var(--text-muted)] [&>svg]:size-4">{item.icon}</span>
                      {page}
                    </span>
                  }
                  hint={<span className="block pl-6">{t(item.descKey)}</span>}
                  lead={
                    <input
                      id={controlId}
                      type="checkbox"
                      className="relative z-10 size-4 shrink-0"
                      checked={!hidden.includes(item.href)}
                      aria-label={t("settingsClient.navigation.showPage", { page })}
                      aria-describedby={`${controlId}-hint`}
                      onChange={(event) => setShown(item.href, event.target.checked)}
                    />
                  }
                />
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
