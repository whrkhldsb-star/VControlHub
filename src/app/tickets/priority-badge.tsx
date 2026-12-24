import { Badge } from "@/components/ui-primitives";
import type { Tone } from "@/lib/ui/classes";

/** The priorities that ask for attention are coloured; the others are plain tags like the category beside them. */
const PRIORITY_TONE: Record<string, Tone> = { HIGH: "warning", URGENT: "danger" };

export function PriorityBadge({ priority, label }: { priority: string; label: string }) {
  return <Badge tone={PRIORITY_TONE[priority]}>{label}</Badge>;
}
