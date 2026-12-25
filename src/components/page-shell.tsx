/**
 * Shared page-layout primitives used across dashboard pages.
 *
 * Previously each page defined its own Shell / Card / EmptyState / StatCard,
 * leading to ~80 lines of copy-pasted code.  This module centralises them
 * and fixes the semantic issue of nested <main> tags (root layout already
 * provides <main>, so PageShell uses a <div> instead).
 */

import type { ReactNode } from "react";
import { LocalizedText } from "./localized-text";
import { ButtonLink } from "./action-button";
import { File as FileIcon } from "./icons";
import { Chip } from "./ui-primitives";
import { PageHeaderIcon } from "./page-header-icon";
import { cn } from "@/lib/ui/cn";

export { StatCard, type Metric, MetricPanel } from "./page-shell/metrics";
export { Card, Section, CountBadge, ListPanel, ListRow, SurfacePanel } from "./page-shell/panels";

/* ── ToggleChip ────────────────────────────────────────────────────── */
/**
 * Two-state toggle in a toolbar row ("仅自己/全部用户", "批量模式"): a
 * control-height <Chip>. Active = accent tint (or warning), inactive = neutral.
 */
export function ToggleChip({
  active,
  onClick,
  children,
  tone = "accent",
  ariaLabel,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  tone?: "accent" | "warn";
  ariaLabel?: string;
}) {
  return (
    <Chip size="md" selected={active} tone={tone === "warn" ? "warning" : "accent"} onClick={onClick} aria-label={ariaLabel}>
      {children}
    </Chip>
  );
}

/* ── PageShell ──────────────────────────────────────────────────────── */

/**
 * Page frame: one width and one set of gutters for every page, so titles line
 * up under the breadcrumb everywhere. `width="narrow"` caps the content for
 * reading-width pages (forms, public status) but keeps it left-aligned in the
 * same frame instead of centring it.
 */
export function PageShell({
  children,
  width = "wide",
  navigation = true,
}: {
  children: ReactNode;
  width?: "wide" | "narrow";
  /** Public pages have no application chrome to sit inside. */
  navigation?: boolean;
}) {
  return (
    <div data-page-shell data-shell={navigation ? "app" : "public"} className="min-w-0 text-[var(--text-primary)]">
      <div
        className={`mx-auto min-w-0 max-w-[var(--content-max)] px-4 sm:px-6 lg:px-8 ${navigation ? "pb-10 pt-5 lg:pb-14 lg:pt-7" : "py-10 sm:py-14"}`}
      >
        {width === "narrow" ? <div className={cn("min-w-0 max-w-5xl", !navigation && "mx-auto")}>{children}</div> : children}
      </div>
    </div>
  );
}

/* ── PageHeader ─────────────────────────────────────────────────────── */

type PageHeaderProps = {
  eyebrow: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
};

export function PageHeader({ eyebrow, title, description, children, className = "mb-6" }: PageHeaderProps) {
  return (
    <header className={`${className} relative overflow-visible`} data-page-header>
      <div className="flex flex-col gap-3 sm:gap-4 lg:flex-row lg:items-start lg:justify-between">
        {/* A one-line title centres on the icon tile; with a description they align at the top. */}
        <div className={`flex min-w-0 max-w-3xl gap-3.5 overflow-visible sm:gap-4 ${description ? "items-start" : "items-center"}`}>
          <PageHeaderIcon />
          <div className="min-w-0">
            {eyebrow ? (
              <p
                data-page-eyebrow
                className="mb-2 text-xs font-medium text-[var(--accent)]"
              >
                {eyebrow}
              </p>
            ) : null}
            <h1 className="ui-title-page break-words">
              {title}
            </h1>
            {description ? (
              <p className="mt-1 max-w-3xl text-sm leading-6 text-[var(--text-muted)]">{description}</p>
            ) : null}
          </div>
        </div>
        {children ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 lg:shrink-0 lg:justify-end lg:pt-0.5" data-page-actions>
            {children}
          </div>
        ) : null}
      </div>
    </header>
  );
}

/* ── Toolbar ────────────────────────────────────────────────────────── */

/**
 * Layout blocks carry a default bottom margin unless the caller sets its own
 * (`cn` does not resolve conflicting utilities, so both would otherwise ship).
 */
function withDefaultMargin(defaultMargin: string, className = "") {
  return /(^|\s)!?(m|my|mb)-/.test(className) ? className : `${defaultMargin} ${className}`.trim();
}

/** Action/filter row under page headers. */
export function Toolbar({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-toolbar
      className={`flex min-w-0 flex-wrap items-center gap-2 ${withDefaultMargin("mb-4", className)}`}
    >
      {children}
    </div>
  );
}

/* ── EmptyState ─────────────────────────────────────────────────────── */

/**
 * Shared empty-state visual language: an icon tile (default file glyph)
 * above the copy, optional action. "simple" centers inside the existing
 * panel chrome (ListPanel body etc.); "boxed" adds the dashed card for
 * page-level blocks that have no panel of their own.
 */
export function EmptyState({
  title,
  text,
  children,
  variant = "simple",
  icon,
  action,
}: {
  /** What is empty, in a few words ("No budgets"); `text` or `children` then says what to do about it. */
  title?: string;
  /** Convenience string text. Ignored when `children` is provided. */
  text?: string;
  /** Rich content (e.g. JSX expression). Takes precedence over `text`. */
  children?: ReactNode;
  /** "simple" = plain centered block; "boxed" = dashed-border card */
  variant?: "simple" | "boxed";
  icon?: ReactNode;
  action?: ReactNode;
}) {
  const body = children ?? text;
  const content = (
    <>
      <div
        className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)] shadow-[var(--shadow-xs)] [&>svg]:h-5 [&>svg]:w-5"
        aria-hidden="true"
      >
        {icon ?? <FileIcon size={20} />}
      </div>
      {title ? <p className="mb-1 text-sm font-medium text-[var(--text-secondary)]">{title}</p> : null}
      {body ? <div className="max-w-md text-sm leading-6 text-[var(--text-muted)]">{body}</div> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </>
  );
  if (variant === "boxed") {
    return (
      <div
        data-empty-state="boxed"
        className="flex flex-col items-center justify-center border border-dashed border-[var(--border)] bg-[var(--surface-subtle)] px-4 py-12 text-center"
      >
        {content}
      </div>
    );
  }
  return (
    <div data-empty-state className="flex flex-col items-center justify-center px-4 py-10 text-center">
      {content}
    </div>
  );
}

/* ── StatGrid ───────────────────────────────────────────────────────── */

/** Responsive metric row under page headers. */
export function StatGrid({
  children,
  className = "",
  cols = 4,
}: {
  children: ReactNode;
  className?: string;
  /** Preferred desktop column count (2–5). */
  cols?: 2 | 3 | 4 | 5;
}) {
  // Wherever the grid has two columns, an odd last card takes the whole row instead of leaving a hole beside it.
  const colCls =
    cols === 2
      ? "sm:grid-cols-2 min-[341px]:[&>*:last-child:nth-child(odd)]:col-span-2"
      : cols === 3
        ? "sm:grid-cols-2 lg:grid-cols-3 min-[341px]:max-lg:[&>*:last-child:nth-child(odd)]:col-span-2"
        : cols === 5
          ? "sm:grid-cols-2 lg:grid-cols-5 min-[341px]:max-lg:[&>*:last-child:nth-child(odd)]:col-span-2"
          : "sm:grid-cols-2 lg:grid-cols-4 min-[341px]:max-lg:[&>*:last-child:nth-child(odd)]:col-span-2";
  return (
    <section data-stat-grid className={`grid grid-cols-2 gap-3 max-[340px]:grid-cols-1 ${colCls} ${withDefaultMargin("mb-6", className)}`}>
      {children}
    </section>
  );
}

/* ── PermissionDenied ───────────────────────────────────────────────── */

/* ── StatusScreen ───────────────────────────────────────────────────── */
/**
 * A whole-area message instead of page content: not found, offline, an error
 * boundary, missing permission. Every one of them has the same anatomy, so
 * they share this layout.
 */
export function StatusScreen({
  icon,
  tone = "neutral",
  eyebrow,
  title,
  titleAs: Title = "h1",
  titleId,
  description,
  details,
  actions,
  className,
}: {
  icon?: ReactNode;
  tone?: "neutral" | "danger";
  eyebrow?: ReactNode;
  title: ReactNode;
  titleAs?: "h1" | "h2";
  titleId?: string;
  description?: ReactNode;
  /** Supporting block under the description (error id, notice). */
  details?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div data-status-screen className={cn("flex min-h-[60dvh] items-center justify-center px-4 py-12 text-center", className)}>
      <div className="w-full max-w-md">
        {icon ? (
          <div
            aria-hidden="true"
            className={cn(
              "mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl border shadow-[var(--shadow-xs)] [&>svg]:h-[22px] [&>svg]:w-[22px]",
              tone === "danger"
                ? "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]"
                : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]",
            )}
          >
            {icon}
          </div>
        ) : null}
        {eyebrow ? <p className="ui-eyebrow text-[var(--accent)]">{eyebrow}</p> : null}
        <Title id={titleId} className={cn("ui-title-page break-words", eyebrow ? "mt-1.5" : null)}>{title}</Title>
        {description ? <div className="mt-2 text-sm leading-6 text-[var(--text-muted)]">{description}</div> : null}
        {details ? <div className="mt-4">{details}</div> : null}
        {actions ? <div className="mt-6 flex flex-wrap justify-center gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}

export function PermissionDenied() {
  return (
    <PageShell>
      <StatusScreen
        icon={
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        }
        title={<LocalizedText textKey="common.noPermission" fallback="Missing permission" />}
        description={<LocalizedText textKey="common.noPermissionHint" fallback="Your account does not have permission to open this page. Ask a platform administrator if you need access." />}
        actions={
          <ButtonLink href="/dashboard" variant="secondary">
            <LocalizedText textKey="common.backToDashboard" fallback="Back to dashboard" />
          </ButtonLink>
        }
      />
    </PageShell>
  );
}
