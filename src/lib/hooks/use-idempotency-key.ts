import { useCallback, useRef } from "react";

import { randomId } from "@/lib/ui/random-id";

/**
 * The idempotency key of what a form sends. The same body keeps its key, so a second press after a lost answer repeats
 * the request instead of starting another; a changed body gets a new one, and so does the next one after `settle`
 * (called when the server accepted it).
 */
export function useIdempotencyKey(prefix = "") {
  const last = useRef<{ body: string; key: string } | null>(null);
  const keyFor = useCallback((body: string) => {
    if (last.current?.body !== body) last.current = { body, key: `${prefix}${randomId()}` };
    return last.current.key;
  }, [prefix]);
  const settle = useCallback(() => { last.current = null; }, []);
  return { keyFor, settle };
}
