"use client";

import Link from "next/link";

import { useNavigationVisibility } from "@/components/navigation-visibility";
import { Disclosure } from "@/components/ui/disclosure";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * The installation's navigation, limited to pages the server admitted for this account.
 */
export function DashboardFeatureMap({ visibleHrefs }: { visibleHrefs: readonly string[] }) {
  const { t } = useI18n();
  const { groups: navGroups } = useNavigationVisibility();
  const visible = new Set(visibleHrefs);
  const groups = navGroups
    .map((group) => ({ ...group, items: group.items.filter((item) => visible.has(item.href)) }))
    .filter((group) => group.items.length > 0);
  if (groups.length === 0) return null;
  const pageCount = groups.reduce((total, group) => total + group.items.length, 0);

  return (
    <Disclosure
      title={t("dashboard.featureMap.title")}
      description={t("dashboard.featureMap.description", { count: pageCount })}
      className="mt-6"
    >
      <div className="grid gap-x-6 gap-y-5 border-t border-[var(--border-subtle)] px-4 py-4 sm:grid-cols-2 sm:px-5 xl:grid-cols-3">
        {groups.map((group) => (
          <section key={group.id} aria-labelledby={`feature-map-${group.id}`} className="min-w-0">
            <h3 id={`feature-map-${group.id}`} className="ui-title-caption mb-1.5">{t(group.labelKey)}</h3>
            <ul className="space-y-1">
              {group.items.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    className="group flex min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <span aria-hidden className="mt-0.5 flex shrink-0 text-[var(--text-muted)] group-hover:text-[var(--accent)] [&>svg]:h-4 [&>svg]:w-4">
                      {item.icon}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-[var(--text-primary)]">{t(item.labelKey)}</span>
                      <span className="block text-xs leading-5 text-[var(--text-muted)]">{t(item.descKey)}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Disclosure>
  );
}
