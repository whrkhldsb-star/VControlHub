import type { Tone } from "@/lib/ui/classes";

export function usageColor(val: number | undefined, warn = 80, crit = 95): string {
  if (val === undefined) return "text-[var(--text-muted)]";
  if (val >= crit) return "text-[var(--danger)]";
  if (val >= warn) return "text-[var(--warning)]";
  return "text-[var(--success)]";
}

/** Tone equivalent of usageBarColor, for the shared ProgressBar primitive.
 *  undefined → "neutral" (rendered at 0 width, so never visible). */
export function usageBarTone(val: number | undefined, warn = 80, crit = 95): Tone {
  if (val === undefined) return "neutral";
  if (val >= crit) return "danger";
  if (val >= warn) return "warning";
  return "success";
}
