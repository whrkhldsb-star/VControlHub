import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { TONE_CLASS, type Tone } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

type Props = Omit<ComponentPropsWithoutRef<"span">, "children"> & {
  children: ReactNode;
  tone?: Tone;
  size?: "sm" | "md";
};

/**
 * Shared semantic status pill for list, card and table states. It keeps its words on one line and its own width
 * wherever it stands: a squeezed title beside it gives way instead, and a column that stretches its children does
 * not draw it across the whole row.
 */
export function StatusBadge({
  children,
  tone = "neutral",
  size = "sm",
  className,
  ...props
}: Props) {
  return (
    <span
      data-status-badge
      data-tone={tone}
      className={cn(
        "inline-flex w-fit max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border font-medium leading-4",
        size === "sm" ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-xs",
        TONE_CLASS[tone],
        className,
      )}
      {...props}
    >
      {tone !== "neutral" ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}
