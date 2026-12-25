"use client";

import type { CostCurrency, CostSummary } from "@/lib/cost/types";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";

import { formatAmount } from "./cost-page-shared";

/** "2026-12" as a date that every time zone reads as that month. */
const dayOf = (month: string) => new Date(`${month}-01T00:00:00Z`);

/**
 * What twelve months cost, the chosen one among them: a column per month with its amount, credits below the line, the chosen month in
 * full colour. Choosing a column opens that month. With costs in fewer than two months there is nothing to compare,
 * and nothing is drawn.
 */
export function CostMonthChart({ history, month, currency, localeTag, onSelect }: {
  history: CostSummary["history"];
  month: string;
  currency: CostCurrency;
  localeTag: string;
  onSelect: (month: string) => void;
}) {
  const { t } = useI18n();
  const columns = history.map((row) => ({ month: row.month, amount: Number(row.totalAmount) }));
  const withCosts = columns.filter((column) => column.amount !== 0);
  if (withCosts.length < 2) return null;

  const top = Math.max(0, ...columns.map((column) => column.amount));
  const bottom = Math.min(0, ...columns.map((column) => column.amount));
  const share = (amount: number) => (amount / (top - bottom)) * 100;
  const zero = share(top);
  const full = (value: string) => new Intl.DateTimeFormat(localeTag, { year: "numeric", month: "long", timeZone: "UTC" }).format(dayOf(value));
  const short = new Intl.DateTimeFormat(localeTag, { month: "short", timeZone: "UTC" });
  const whole = { style: "currency", currency, maximumFractionDigits: 0 } as const;
  const plain = new Intl.NumberFormat(localeTag, whole);
  const compact = new Intl.NumberFormat(localeTag, { ...whole, notation: "compact" });
  const label = (amount: number) => (Math.abs(amount) < 100_000 ? plain : compact).format(amount);
  const money = (amount: number) => formatAmount(amount.toFixed(2), currency, localeTag);
  const most = withCosts.reduce((best, column) => (column.amount > best.amount ? column : best));

  return (
    <section data-card className="p-5">
      <h2 className="ui-title-section">{t("costPage.history.title")}</h2>
      <p className="mt-1 text-xs text-[var(--text-muted)]">
        {t("costPage.history.summary", { from: full(columns[0]!.month), to: full(columns.at(-1)!.month), total: money(columns.reduce((sum, column) => sum + column.amount, 0)), month: full(most.month), amount: money(most.amount) })}
      </p>
      <div className="mt-4 flex gap-0.5 sm:gap-2">
        {columns.map((column, index) => {
          const chosen = column.month === month;
          const start = column.amount > 0 ? share(top - column.amount) : zero;
          return (
            <button
              key={column.month}
              type="button"
              onClick={() => onSelect(column.month)}
              aria-current={chosen ? "true" : undefined}
              aria-label={t("costPage.history.month", { month: full(column.month), amount: money(column.amount) })}
              title={t("costPage.history.month", { month: full(column.month), amount: money(column.amount) })}
              className="flex min-w-0 flex-1 flex-col items-stretch rounded-md pb-1 pt-5 transition-colors hover:bg-[var(--surface-hover)]"
            >
              <span aria-hidden className="relative mx-0.5 block h-28">
                <span className="absolute inset-x-0 border-t border-[var(--chart-grid)]" style={{ top: `${zero}%` }} />
                {column.amount !== 0 ? (
                  <>
                    <span
                      className={cn("absolute inset-x-0 mx-auto max-w-10 bg-[var(--chart-1)]", column.amount > 0 ? "rounded-t-sm" : "rounded-b-sm", chosen ? undefined : "opacity-45")}
                      style={{ top: `${start}%`, height: `max(3px, ${share(Math.abs(column.amount))}%)` }}
                    />
                    {/* A phone's columns are too narrow for an amount each: the sentence above and the month's own total say them. */}
                    <span className="absolute left-1/2 hidden -translate-x-1/2 -translate-y-full whitespace-nowrap pb-0.5 text-[11px] tabular-nums text-[var(--text-muted)] sm:block" style={{ top: `${start}%` }}>
                      {label(column.amount)}
                    </span>
                  </>
                ) : null}
              </span>
              <span aria-hidden className={cn("mt-1.5 text-center text-[11px] leading-4", chosen ? "font-semibold text-[var(--text-primary)]" : "text-[var(--text-muted)]")}>
                {short.format(dayOf(column.month))}
                {/* The year where it begins, and at the first column unless the next one says it: two years side by side run into each other on a phone. */}
                <span className="block h-4 font-normal text-[var(--text-muted)]">{column.month.endsWith("-01") || (index === 0 && !columns[1]?.month.endsWith("-01")) ? column.month.slice(0, 4) : null}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
