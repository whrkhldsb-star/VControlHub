"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { serializeBigInt } from "@/lib/format/bigint-json";
import { pageCount, type PageInfo } from "@/lib/http/pagination";
import { ArrowLeft, ChevronRight } from "./icons";
import { IconButton } from "./ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

export function Pagination({
  page,
  pageSize,
  totalItems,
  onPageChange,
  onPageSizeChange,
  loading = false,
}: Omit<PageInfo, "totalPages"> & {
  onPageChange: (page: number) => void;
  onPageSizeChange?: (pageSize: number) => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  const pages = pageCount(totalItems, pageSize);
  const pageEnd = BigInt(page) * BigInt(pageSize);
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
            {[25, 50, 100, 200].map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
      ) : null}
      <div className="flex items-center gap-2">
        <IconButton
          label={t("common.pagination.previous")}
          disabled={loading || page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ArrowLeft size={16} aria-hidden />
        </IconButton>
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
          <IconButton
            label={t("common.pagination.go")}
            type="submit"
            disabled={loading}
          >
            <ChevronRight size={14} aria-hidden />
          </IconButton>
        </form>
        <IconButton
          label={t("common.pagination.next")}
          disabled={loading || page >= BigInt(pages)}
          onClick={() => onPageChange(page + 1)}
        >
          <ChevronRight size={18} aria-hidden />
        </IconButton>
      </div>
    </nav>
  );
}
