"use client";

import { Children, useRef, useState, type ReactNode } from "react";

import { Pagination } from "@/components/pagination";

/** A list that is all in the browser, shown a page at a time; `resetKey` (a filter) goes back to the first page. */
export function PaginatedList({
  children,
  pageSize = 20,
  resetKey,
  className,
}: {
  children: ReactNode;
  pageSize?: number;
  resetKey?: string | number;
  className?: string;
}) {
  const items = Children.toArray(children);
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const [pagination, setPagination] = useState<{
    page: number;
    resetKey: string | number | undefined;
  }>(() => ({ page: 1, resetKey }));
  const page = Object.is(pagination.resetKey, resetKey) ? pagination.page : 1;
  const safePage = Math.min(page, pageCount);
  const start = (safePage - 1) * pageSize;
  const rootRef = useRef<HTMLDivElement | null>(null);

  const changePage = (next: number) => {
    setPagination({ page: Math.min(Math.max(next, 1), pageCount), resetKey });
    rootRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  return (
    <div ref={rootRef} className={className}>
      {items.slice(start, start + pageSize)}
      {pageCount > 1 ? <Pagination page={safePage} pageSize={pageSize} totalItems={items.length} onPageChange={changePage} /> : null}
    </div>
  );
}
