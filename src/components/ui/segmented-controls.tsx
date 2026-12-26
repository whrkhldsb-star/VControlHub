import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/ui/cn";
import { OverflowSections } from "../overflow-sections";

export type SegmentedTabItem = {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
  /** Connect to an existing tabpanel without imposing page-specific IDs. */
  panelId?: string;
  tabId?: string;
};

/**
 * The look of one tab, shared by button tabs (SegmentedTabs) and link tabs
 * (TabNav) so both stay identical when either changes.
 */
export function tabItemClass(active: boolean, variant: "underline" | "pills" = "underline") {
  return cn(
    "group relative flex min-w-0 shrink-0 items-center gap-2 whitespace-nowrap text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
    variant === "pills"
      ? cn("min-h-[var(--control-height-sm)] rounded-md px-3", active
        ? "bg-[var(--surface)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]"
        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]")
      : cn("min-h-10 px-3 pb-2.5 pt-2", active
        ? "text-[var(--text-primary)] after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-[var(--accent)]"
        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"),
  );
}

const PILL_TRACK = "gap-0.5 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5";

function tabListClass(variant: "underline" | "pills") {
  return variant === "pills"
    ? cn("w-fit max-w-full", PILL_TRACK)
    : "gap-1 border-b border-[var(--border)]";
}

/** Tabs that navigate between pages (links with aria-current), styled like SegmentedTabs. */
export function TabNav({
  items,
  ariaLabel,
  variant = "underline",
  className,
}: {
  items: Array<{ href: string; label: ReactNode; active: boolean; badge?: ReactNode }>;
  ariaLabel: string;
  variant?: "underline" | "pills";
  className?: string;
}) {
  return (
    <OverflowSections items={items.map(item => ({ ...item, id: item.href }))} value={items.find(item => item.active)?.href}>
    <nav aria-label={ariaLabel} data-tab-nav className={cn("flex min-w-0 overflow-x-auto", tabListClass(variant), className)}>
      {items.map((item) => (
        <Link key={item.href} href={item.href} aria-current={item.active ? "page" : undefined} className={tabItemClass(item.active, variant)}>
          <span>{item.label}</span>
          {item.badge != null ? (
            <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] px-1.5 text-[11px] font-semibold tabular-nums text-[var(--text-muted)]">{item.badge}</span>
          ) : null}
        </Link>
      ))}
    </nav></OverflowSections>
  );
}

/**
 * Tab strip. `underline` (default) for switching page sections; `pills` for a
 * compact segmented filter (e.g. All / Linux / Windows).
 */
export function SegmentedTabs({
  items,
  value,
  onChange,
  ariaLabel,
  className,
  variant = "underline",
}: {
  items: SegmentedTabItem[];
  value: string;
  onChange: (id: string) => void;
  ariaLabel: string;
  className?: string;
  variant?: "underline" | "pills";
}) {
  return (
    <OverflowSections items={items} value={value} onSelect={onChange}>
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-segmented-tabs
      data-variant={variant}
      className={cn("flex min-w-0 overflow-x-auto", tabListClass(variant), className)}
      onKeyDown={(event) => {
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'));
        const index = tabs.indexOf(event.target as HTMLButtonElement);
        if (index < 0 || tabs.length === 0) return;
        let next: number;
        if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
        else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = tabs.length - 1;
        else return;
        event.preventDefault();
        tabs[next]?.focus();
        tabs[next]?.click();
      }}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={item.tabId}
            aria-selected={active}
            aria-controls={item.panelId}
            tabIndex={item.id === (items.find((tab) => tab.id === value && !tab.disabled)?.id ?? items.find((tab) => !tab.disabled)?.id) ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange(item.id)}
            title={typeof item.description === "string" ? item.description : undefined}
            className={tabItemClass(active, variant)}
          >
            {item.icon ? (
              <span className={cn("text-base leading-none [&>svg]:h-4 [&>svg]:w-4", active ? "text-[var(--accent)]" : "")} aria-hidden>
                {item.icon}
              </span>
            ) : null}
            <span>{item.label}</span>
            {item.badge != null ? (
              <span
                className={cn(
                  "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
                  active ? "bg-[var(--accent-bg)] text-[var(--accent)]" : "bg-[var(--surface-elevated)] text-[var(--text-muted)]",
                )}
              >
                {item.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div></OverflowSections>
  );
}

export type SegmentedOption<T extends string> = {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
  /** Accessible name when the visible label is shortened or hidden. */
  ariaLabel?: string;
  /** Colour of the selected state when choosing it deserves attention. */
  tone?: "warning" | "danger";
};

/**
 * One choice out of a few (TOTP / recovery code, filename / content), as a
 * group of toggle buttons with the same look as `SegmentedTabs variant="pills"`.
 * Use SegmentedTabs when the choice switches a panel; use this for a value.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "md",
  block = false,
  compactLabels = false,
  className,
}: {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  /** Stretch to the container width with equal segments. */
  block?: boolean;
  /** Show only the icons on phones (options need an icon and ariaLabel). */
  compactLabels?: boolean;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-segmented-control
      className={cn(
        "min-w-0 overflow-x-auto",
        PILL_TRACK,
        block ? "flex w-full" : "inline-flex max-w-full",
        className,
      )}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={option.ariaLabel}
            disabled={option.disabled}
            title={option.title}
            onClick={() => onChange(option.value)}
            className={cn(
              tabItemClass(active, "pills"),
              size === "sm" && "min-h-[var(--control-height-xs)] px-2.5 text-xs",
              block && "flex-1 justify-center",
              active && option.tone === "warning" && "text-[var(--warning)]",
              active && option.tone === "danger" && "text-[var(--danger)]",
              "[&>svg]:h-4 [&>svg]:w-4",
            )}
          >
            {option.icon}
            <span className={cn("truncate", compactLabels && option.icon ? "max-sm:sr-only" : undefined)}>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
