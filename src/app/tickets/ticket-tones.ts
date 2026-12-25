import type { Tone } from "@/lib/ui/classes";

/** A ticket's status in the console's tones, the same on the list and on the ticket itself. */
export const TICKET_STATUS_TONE: Record<string, Tone> = {
  OPEN: "accent",
  IN_PROGRESS: "warning",
  RESOLVED: "success",
  CLOSED: "neutral",
};
