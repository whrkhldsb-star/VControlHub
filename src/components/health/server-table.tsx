import type { ReactNode } from "react";

import { cn } from "@/lib/ui/cn";

/** Keyboard users can scroll the metrics while the server names stay in view. */
export function ServerTableRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      data-card
      role="region"
      aria-label={label}
      tabIndex={0}
      className="relative max-w-full overflow-x-auto overscroll-x-contain p-0"
    >
      {children}
    </div>
  );
}

export function ServerNameHeader({ scope, children }: { scope: "row" | "col"; children: ReactNode }) {
  return (
    <th
      scope={scope}
      className={cn(
        "sticky left-0 z-[1] max-w-[min(40vw,18rem)] px-3 py-2 text-left font-medium",
        scope === "col" ? "bg-[var(--surface-subtle)]" : "bg-[var(--surface)] group-hover/row:bg-[var(--surface-hover)]",
      )}
    >
      {children}
    </th>
  );
}
