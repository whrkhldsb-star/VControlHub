"use client";

import { useEffect } from "react";

/**
 * Command requests whose result the open page already shows: the AI conversation that ran them prints the exit code
 * and output on its card. The notification bell raises no toast for their result there (on a phone one stood over
 * the next approval card); the inbox still lists it. Counted, so two parts of a page may name the same request.
 */
const shown = new Map<string, number>();

export function resultShownOnPage(requestId: string): boolean {
  return shown.has(requestId);
}

/** While the calling component is mounted, the bell leaves the results of these command requests to it. */
export function useResultsShownOnPage(requestIds: readonly string[]) {
  const key = [...new Set(requestIds)].sort().join(" ");
  useEffect(() => {
    const ids = key ? key.split(" ") : [];
    for (const id of ids) shown.set(id, (shown.get(id) ?? 0) + 1);
    return () => {
      for (const id of ids) {
        const left = (shown.get(id) ?? 1) - 1;
        if (left > 0) shown.set(id, left);
        else shown.delete(id);
      }
    };
  }, [key]);
}
