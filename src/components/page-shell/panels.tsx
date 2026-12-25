import type { HTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/ui/cn";

/* ── PanelHeader ────────────────────────────────────────────────────── */

/**
 * The row above a panel's content, the same in every panel: its title (with a count, under an eyebrow), what it
 * holds, and its commands at the end. Each panel adds only its own spacing.
 */
export function PanelHeader({ title, count, eyebrow, description, actions, className, ...rest }: {
  title?: ReactNode;
  count?: ReactNode;
  eyebrow?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "title">) {
  const Description = typeof description === "string" || typeof description === "number" ? "p" : "div";
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2", className)} {...rest}>
      {/* Beside wide commands on a phone the title keeps a readable width: the commands go below it. */}
      <div className="min-w-0 flex-1 basis-40">
        {eyebrow ? <p className="text-xs font-medium text-[var(--accent)]">{eyebrow}</p> : null}
        {title != null || count != null ? (
          <div className="flex min-w-0 items-center gap-2">
            {title != null ? <h2 className="ui-title-section">{title}</h2> : null}
            {count != null ? <CountBadge>{count}</CountBadge> : null}
          </div>
        ) : null}
        {description != null ? <Description className="mt-0.5 max-w-2xl text-[13px] leading-5 text-[var(--text-muted)]">{description}</Description> : null}
      </div>
      {actions ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/* ── Card ───────────────────────────────────────────────────────────── */

const CARD_PADDING = { none: "p-0", sm: "p-3", md: undefined, lg: "p-5 sm:p-6" } as const;
/** Footers bleed to the card edge, so they cancel the card padding. */
const CARD_FOOTER_BLEED = {
  none: "px-4",
  sm: "-mx-3 -mb-3 px-3",
  md: "-mx-4 -mb-4 px-4",
  lg: "-mx-5 -mb-5 px-5 sm:-mx-6 sm:-mb-6 sm:px-6",
} as const;

/**
 * The standard content card. Chrome comes from `[data-card]` in globals.css;
 * `title` / `description` / `actions` render the usual header row and
 * `footer` a hairline-separated action strip.
 */
export function Card({
  children,
  className,
  title,
  description,
  actions,
  footer,
  padding = "md",
  as: Element = "div",
  ...rest
}: {
  children?: ReactNode;
  className?: string;
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  padding?: keyof typeof CARD_PADDING;
  as?: "div" | "section" | "article" | "li";
} & Omit<HTMLAttributes<HTMLElement>, "title">) {
  const hasHeader = title != null || description != null || actions != null;
  // A card that is only its header (a section switched off) keeps the same space above and below it.
  const headerOnly = (children == null || children === false) && !footer;
  return (
    <Element data-card className={[CARD_PADDING[padding], className].filter(Boolean).join(" ") || undefined} {...rest}>
      {hasHeader ? <PanelHeader data-card-header className={headerOnly ? undefined : "mb-3"} title={title} description={description} actions={actions} /> : null}
      {children}
      {footer ? (
        <div data-card-footer className={`${CARD_FOOTER_BLEED[padding]} mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] py-3`}>
          {footer}
        </div>
      ) : null}
    </Element>
  );
}

/* ── Section ────────────────────────────────────────────────────────── */

export function Section({
  title,
  description,
  actions,
  children,
  className = "",
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section data-section className={`space-y-3 ${className}`}>
      {title || actions ? <PanelHeader title={title || undefined} description={description || undefined} actions={actions} /> : null}
      {children}
    </section>
  );
}

/* ── ListPanel ──────────────────────────────────────────────────────── */

/**
 * How many things a list, section or group holds, beside its title: one look for every count shown that way
 * (a list panel's, a folded section's, a group's), instead of "(8)" written into the title. The hairline keeps it
 * a visible pill on a card, whose surface the elevated fill is barely darker than in the dark theme.
 */
export function CountBadge({ children }: { children: ReactNode }) {
  return (
    <span data-count-badge className="inline-flex min-w-6 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-2 py-px text-xs font-medium tabular-nums text-[var(--text-secondary)]">
      {children}
    </span>
  );
}

/**
 * Unified list/table chrome: header + divided body.
 * Use for shares, users, audit, tokens, tickets, etc.
 */
export function ListPanel({
  title,
  description,
  count,
  actions,
  children,
  className = "",
  bodyClassName = "",
  empty,
}: {
  title?: ReactNode;
  /** Optional helper copy under the title (list scope / filter guidance). */
  description?: ReactNode;
  count?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
  /** When provided and truthy, replaces body content (typical empty state). */
  empty?: ReactNode;
}) {
  return (
    <div data-list-panel className={`min-w-0 ${className}`}>
      {title != null || description != null || count != null || actions != null ? (
        <PanelHeader
          data-list-panel-header
          className="border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5"
          title={title}
          count={count}
          description={description}
          actions={actions}
        />
      ) : null}
      <div
        data-list-panel-body
        className={`divide-y divide-[var(--border-subtle)] ${bodyClassName}`}
      >
        {empty ?? children}
      </div>
    </div>
  );
}

/** One row inside ListPanel — consistent padding + hover. */
export function ListRow({
  children,
  className = "",
  onClick,
}: {
  children: ReactNode;
  className?: string;
  onClick?: () => void;
}) {
  const interactive = typeof onClick === "function";
  return (
    <div
      data-list-row
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
      className={`px-4 py-3 transition-colors hover:bg-[var(--surface-hover)] sm:px-5 ${
        interactive ? "cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]" : ""
      } ${className}`}
    >
      {children}
    </div>
  );
}

/**
 * Titled card for create forms and secondary blocks: Card chrome with a
 * 16px rhythm between its children.
 */
export function SurfacePanel({
  children,
  className = "",
  title,
  description,
  actions,
}: {
  children: ReactNode;
  className?: string;
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div data-surface-panel data-card className={`space-y-4 p-5 ${className}`}>
      {title || actions ? <PanelHeader title={title || undefined} description={description || undefined} actions={actions} /> : null}
      {children}
    </div>
  );
}
