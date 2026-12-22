import { Badge, type BadgeTone } from "@/components/ui-primitives";

/** The priorities that ask for attention are coloured; the others are plain tags like the category beside them. */
const PRIORITY_TONE: Record<string, BadgeTone> = { HIGH: "warning", URGENT: "danger" };

export function PriorityBadge({ priority, label }: { priority: string; label: string }) {
  return <Badge tone={PRIORITY_TONE[priority]}>{label}</Badge>;
}
