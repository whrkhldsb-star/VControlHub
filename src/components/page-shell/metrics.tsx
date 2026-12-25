import Link from "next/link";
import type { HTMLAttributes, ReactNode } from "react";

import { PanelHeader } from "./panels";

/* ── StatCard ───────────────────────────────────────────────────────── */

const ACCENT_COLORS = {
  accent: { value: "text-[var(--accent)]", dot: "bg-[var(--accent)]" },
  warning: { value: "text-[var(--warning)]", dot: "bg-[var(--warning)]" },
  danger: { value: "text-[var(--danger)]", dot: "bg-[var(--danger)]" },
  success: { value: "text-[var(--success)]", dot: "bg-[var(--success)]" },
} as const;

type AccentColor = keyof typeof ACCENT_COLORS;

export function StatCard({
  label,
  value,
  accent,
  accentColor,
  detail,
  className,
}: {
  label: string;
  value: string | number;
  accent?: boolean;
  accentColor?: AccentColor;
  detail?: string;
  className?: string;
}) {
  const c = accent && accentColor ? ACCENT_COLORS[accentColor] : null;
  return (
    <article
      data-card
      data-stat-card
      data-stat-tone={c ? accentColor : undefined}
      className={`relative overflow-hidden ${className ?? ""}`}
    >
      {/* The label wraps: cut to one line it read "Backups older than 3…" on a phone. */}
      <div className="flex items-start gap-1.5 text-[12.5px] font-medium leading-4 text-[var(--text-muted)]">
        {c ? <span aria-hidden="true" className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${c.dot}`} /> : null}
        <span className="min-w-0 break-words">{label}</span>
      </div>
      <div className={`mt-2.5 break-words text-[1.625rem] font-semibold leading-none tracking-tight tabular-nums ${c ? c.value : "text-[var(--text-primary)]"}`}>
        {value}
      </div>
      {detail ? <p className="mt-2 text-xs leading-4 text-[var(--text-muted)]">{detail}</p> : null}
    </article>
  );
}

/* ── MetricPanel ────────────────────────────────────────────────────── */

export type Metric = {
  label: string;
  value: ReactNode;
  /** Colour of the value and its dot; omit for neutral figures. */
  tone?: AccentColor;
  detail?: ReactNode;
  href?: string;
};

/**
 * A titled card of related figures separated by hairlines — one surface for
 * a group of numbers instead of a card per number.
 */
export function MetricPanel({
  title,
  eyebrow,
  description,
  actions,
  metrics,
  columns = 4,
  className = "",
  ...rest
}: {
  title?: ReactNode;
  eyebrow?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  metrics: Metric[];
  /** Desktop column count. */
  columns?: 2 | 3 | 4 | 6;
  className?: string;
} & Omit<HTMLAttributes<HTMLElement>, "title">) {
  const colCls = columns === 2 ? "sm:grid-cols-2" : columns === 3 ? "sm:grid-cols-3" : columns === 6 ? "sm:grid-cols-3 xl:grid-cols-6" : "sm:grid-cols-2 lg:grid-cols-4";
  return (
    <section data-card data-metric-panel className={`!p-0 ${className}`} {...rest}>
      {title != null || actions != null ? (
        <PanelHeader className="px-4 pb-3 pt-3.5 sm:px-5" eyebrow={eyebrow} title={title} description={description || undefined} actions={actions} />
      ) : null}
      <div className={`grid grid-cols-2 gap-px overflow-hidden rounded-b-[var(--radius-card)] border-t border-[var(--border-subtle)] bg-[var(--border-subtle)] ${title == null && actions == null ? "rounded-t-[var(--radius-card)] border-t-0" : ""} ${colCls}`}>
        {metrics.map((metric, index) => {
          const fill = index === metrics.length - 1 && metrics.length % 2 === 1 ? " max-sm:col-span-2" : "";
          const c = metric.tone ? ACCENT_COLORS[metric.tone] : null;
          // Three rows shared with the other cells (subgrid): a label that wraps to two lines moves the whole row's
          // values down together. Cut to one line, English labels read "Pending appr…", "Unread notific…".
          const body = (
            <>
              <div className="flex items-start gap-1.5 text-[12.5px] font-medium leading-4 text-[var(--text-muted)]">
                {c ? <span aria-hidden="true" className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${c.dot}`} /> : null}
                <span className="min-w-0 break-words">{metric.label}</span>
              </div>
              <div className={`mt-1.5 break-words text-[22px] font-semibold leading-tight tracking-tight tabular-nums ${c ? c.value : "text-[var(--text-primary)]"}`}>
                {metric.value}
              </div>
              <div className="mt-0.5 text-xs text-[var(--text-muted)] empty:hidden">{metric.detail}</div>
            </>
          );
          const cell = `row-span-3 grid grid-rows-subgrid content-start gap-0 bg-[var(--surface)] px-4 py-3.5 sm:px-5${fill}`;
          return metric.href ? (
            <Link key={metric.label} href={metric.href} className={`${cell} transition hover:bg-[var(--surface-hover)]`}>{body}</Link>
          ) : (
            <div key={metric.label} className={cell}>{body}</div>
          );
        })}
      </div>
    </section>
  );
}
