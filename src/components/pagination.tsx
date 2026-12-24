"use client";

import type { ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { serializeBigInt } from "@/lib/format/bigint-json";
import { pageCount, type PageInfo } from "@/lib/http/pagination";
import { ActionButton, ButtonLink } from "./action-button";
import { ArrowLeft, ChevronRight } from "./icons";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

const PAGE_SIZES = [25, 50, 100, 200];

/** A list turns its pages itself, or (rendered on the server) is the address `pageHref` with `page=N`. */
type Turning =
  | { onPageChange: (page: number) => void; pageHref?: undefined }
  | { /** The list's address without a page. */ pageHref: string; onPageChange?: undefined };

function pageLink(base: string, page: number) {
  return page > 1 ? `${base}${base.includes("?") ? "&" : "?"}page=${page}` : base;
}

/** The pages of a list. Nothing where there is nothing to turn: one page, in the smallest size a person can choose. */
export function Pagination({
  page,
  pageSize,
  totalItems,
  onPageChange,
  pageHref,
  onPageSizeChange,
  loading = false,
}: Omit<PageInfo, "totalPages"> & Turning & {
  onPageSizeChange?: (pageSize: number) => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  if (page <= 1 && BigInt(totalItems) <= BigInt(onPageSizeChange ? PAGE_SIZES[0]! : pageSize)) return null;
  const pages = pageCount(totalItems, pageSize);
  const pageEnd = BigInt(page) * BigInt(pageSize);
  // An old link can lead past the end; the way back is the last page there is.
  const previous = BigInt(page) > BigInt(pages) ? Number(pages) : page - 1;
  const step = (target: number, label: string, disabled: boolean, icon: ReactNode) =>
    pageHref !== undefined && !disabled ? (
      <ButtonLink href={pageLink(pageHref, target)} variant="ghost" size="sm" square aria-label={label} title={label}>{icon}</ButtonLink>
    ) : (
      <ActionButton variant="ghost" size="sm" square aria-label={label} title={label} disabled={disabled} onClick={() => onPageChange?.(target)}>{icon}</ActionButton>
    );
  return (
    <nav
      aria-label={t("common.pagination.label")}
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] py-3 text-xs text-[var(--text-secondary)]"
    >
      <span aria-live="polite">
        {t("common.pagination.range", {
          start: totalItems ? serializeBigInt(pageEnd - BigInt(pageSize) + BigInt(1)) : 0,
          end: pageEnd < BigInt(totalItems) ? serializeBigInt(pageEnd) : totalItems,
          total: totalItems,
        })}
      </span>
      {onPageSizeChange ? (
          <select
            aria-label={t("common.pagination.pageSize")}
            value={pageSize}
            disabled={loading}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            className={cn(UI_INPUT, "h-9 w-auto")}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
      ) : null}
      <div className="flex items-center gap-2">
        {step(previous, t("common.pagination.previous"), loading || page <= 1, <ArrowLeft size={16} aria-hidden />)}
        {onPageChange ? (
          <form
            key={page}
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              const value = Number(new FormData(event.currentTarget).get("page"));
              if (
                Number.isSafeInteger(value) &&
                value >= 1 &&
                value <= BigInt(pages) &&
                value !== page
              )
                onPageChange(value);
            }}
          >
            <input
              name="page"
              type="number"
              min={1}
              max={pages}
              defaultValue={page}
              disabled={loading}
              aria-label={t("common.pagination.page")}
              className={cn(UI_INPUT, "h-9 w-16 text-center tabular-nums")}
            />
            <span className="tabular-nums">/ {pages}</span>
            <ActionButton variant="ghost" size="sm" type="submit" disabled={loading}>{t("common.pagination.go")}</ActionButton>
          </form>
        ) : (
          <span className="tabular-nums">{page} / {pages}</span>
        )}
        {step(page + 1, t("common.pagination.next"), loading || page >= BigInt(pages), <ChevronRight size={18} aria-hidden />)}
      </div>
    </nav>
  );
}
