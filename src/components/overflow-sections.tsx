"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { IconChevronDown } from "./nav-icons";
import { Menu, MenuItem } from "./ui/menu";

type Section = { id: string; label: ReactNode; href?: string; disabled?: boolean };
type Fade = "start" | "end" | "both";

/**
 * A tab strip wider than its space (a phone) scrolls sideways, fades at the edge where more tabs follow, and ends
 * in one small button that lists every section. The strip already shows the current tab, so nothing above it
 * names it again.
 */
export function OverflowSections({ items, value, onSelect, children }: {
  items: Section[]; value?: string; onSelect?: (id: string) => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [fade, setFade] = useState<Fade | undefined>();
  useLayoutEffect(() => {
    const strip = frame.current?.firstElementChild;
    if (!(strip instanceof HTMLElement)) return;
    const edges = () => {
      const before = strip.scrollLeft > 1;
      const after = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
      setFade(before && after ? "both" : before ? "start" : after ? "end" : undefined);
    };
    const measure = () => {
      const clipped = strip.clientWidth > 0 && strip.scrollWidth > strip.clientWidth + 1;
      setOverflow(clipped);
      if (clipped) {
        const active = strip.querySelector('[aria-current="page"], [aria-selected="true"]');
        if (active) {
          const viewport = strip.getBoundingClientRect(), item = active.getBoundingClientRect();
          if (item.left < viewport.left) strip.scrollLeft += item.left - viewport.left;
          else if (item.right > viewport.right) strip.scrollLeft += item.right - viewport.right;
        }
      }
      edges();
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(strip);
    for (const item of strip.children) observer?.observe(item);
    window.addEventListener("resize", measure);
    strip.addEventListener("scroll", edges, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      strip.removeEventListener("scroll", edges);
    };
  }, [items, value]);
  return <div className="flex min-w-0 max-w-full items-center gap-1">
    <div ref={frame} data-tab-fade={overflow ? fade : undefined} className="min-w-0 flex-1">{children}</div>
    {overflow && <Menu label={t("ux.allSections")} trigger={<IconChevronDown size={16} aria-hidden />} caret={false} square
      variant="ghost" size="sm" align="end">
      {items.map(item => item.href ? <MenuItem key={item.id} href={item.href}>{item.label}</MenuItem>
        : <MenuItem key={item.id} checked={item.id === value} disabled={item.disabled} onSelect={() => onSelect?.(item.id)}>{item.label}</MenuItem>)}
    </Menu>}
  </div>;
}
