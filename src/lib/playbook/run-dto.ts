import type { Prisma } from "@prisma/client";
import { toJsonDto } from "@/lib/format/bigint-json";
import type { PlaybookRunRecord } from "./types";

/**
 * A run as the page and the API hand it out: one shape for both. A playbook's history is painted by the page, read
 * again from GET /api/playbooks/[id]/runs and prepended to by the answer of a run or dry-run request, so its rows
 * come from here whichever way they arrive.
 */
export function toPlaybookRunDto(run: PlaybookRunRecord) {
  // A trigger context is JSON: the stored column, or the part of it this reader may see.
  return toJsonDto({ ...run, triggerContext: run.triggerContext as Prisma.JsonValue });
}

export type PlaybookRunDto = ReturnType<typeof toPlaybookRunDto>;
