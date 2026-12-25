"use client";

import { useFormStatus } from "react-dom";

import { cn } from "@/lib/ui/cn";
import type { ActionButtonVariant, ButtonSize } from "@/components/action-button";

/**
 * Form submit button with `useFormStatus` pending state.
 *
 * Always attaches `[data-action-button]` so theme tokens apply. Use `variant`
 * for semantic looks; keep `className` for layout only (`w-full`, `flex-1`).
 */
export function SubmitButton({
  pendingLabel,
  children,
  className,
  name,
  value,
  disabled,
  variant = "primary",
  size = "md",
  block,
}: {
  pendingLabel: string;
  children: React.ReactNode;
  className?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  variant?: ActionButtonVariant;
  size?: ButtonSize;
  block?: boolean;
}) {
  const { pending } = useFormStatus();

  return (
    <button
      type="submit"
      name={name}
      value={value}
      disabled={pending || disabled}
      aria-busy={pending}
      data-action-button=""
      data-variant={variant}
      data-size={size !== "md" ? size : undefined}
      data-block={block ? "" : undefined}
      className={cn(className)}
    >
      {pending ? pendingLabel : children}
    </button>
  );
}
