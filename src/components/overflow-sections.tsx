"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { Menu, MenuItem } from "./ui/menu";

type Section = { id: string; label: ReactNode; href?: string; disabled?: boolean };
export function OverflowSections({ items, value, onSelect, children }: {
  items: Section[]; value?: string; onSelect?: (id: string) => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const strip = root.current?.lastElementChild;
    if (!(strip instanceof HTMLElement)) return;
    const measure = () => {
      const clipped = strip.clientWidth > 0 && strip.scrollWidth > strip.clientWidth + 1;
      setOverflow(clipped);
      if (!clipped) return;
      const active = strip.querySelector('[aria-current="page"], [aria-selected="true"]');
      if (!active) return;
      const viewport = strip.getBoundingClientRect(), item = active.getBoundingClientRect();
      if (item.left < viewport.left) strip.scrollLeft += item.left - viewport.left;
      else if (item.right > viewport.right) strip.scrollLeft += item.right - viewport.right;
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(strip);
    for (const item of strip.children) observer?.observe(item);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [items, value]);
  return <div ref={root} className="min-w-0 max-w-full">
    {overflow && <div className="mb-1 flex min-w-0 items-center justify-between gap-2 text-sm">
      <span className="truncate font-semibold">{items.find(item => item.id === value)?.label}</span>
      <Menu label={t("ux.allSections")} trigger={t("ux.allSections")} size="sm" align="end">
        {items.map(item => item.href ? <MenuItem key={item.id} href={item.href}>{item.label}</MenuItem>
          : <MenuItem key={item.id} checked={item.id === value} disabled={item.disabled} onSelect={() => onSelect?.(item.id)}>{item.label}</MenuItem>)}
      </Menu>
    </div>}
    {children}
  </div>;
}
