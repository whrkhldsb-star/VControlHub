"use client";

import { Maximize2, Server } from "@/components/icons";
import { cn } from "@/lib/ui/cn";

/**
 * Where the folded workbench waits. At the foot of the screen it covered the phone's tab bar, the assistant's
 * message box and the upload panel; under the top bar at the right it covered a page's own commands on a wide
 * screen. A phone or tablet keeps it under the top bar at the right edge; a wide screen sets it into the top
 * bar's empty middle, over the page's column (between the breadcrumb and the search box, where a laptop's narrower
 * top bar fits only its icon). Above the page, below menus and dialogs.
 */
export const TERMINAL_PILL_DOCK = "pointer-events-none fixed inset-0 z-40 flex items-start justify-end pr-3 pt-[calc(var(--topbar-height)+env(safe-area-inset-top)+0.5rem)] sm:pr-4 lg:justify-center lg:pl-[var(--sidebar-current)] lg:pr-56 lg:pt-2 xl:pr-0";

/** The folded workbench: how many sessions it holds (or can take up again after a reload), and the way back to them. */
export function TerminalPill({ label, live, onOpen }: { label: string; live: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={label}
      data-testid="ssh-terminal-minimized-pill"
      className="pointer-events-auto flex min-h-11 max-w-[calc(100vw-1.5rem)] items-center gap-2 rounded-full lg:min-h-9 border border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface)] px-4 text-xs text-[var(--text-primary)] shadow-2xl transition hover:bg-[var(--surface-elevated)] light:hover:bg-[var(--surface-hover)]"
    >
      <Server size={15} className={cn("shrink-0", live ? "text-[var(--success)]" : "text-[var(--text-muted)]")} aria-hidden />
      <span className="truncate font-medium lg:max-xl:sr-only">{label}</span>
      <Maximize2 size={14} className="shrink-0 text-[var(--text-muted)]" aria-hidden />
    </button>
  );
}
