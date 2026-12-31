import { useCallback, useRef } from "react";

import { randomId } from "@/lib/ui/random-id";

/**
 * The idempotency key of what a form sends. The same body keeps its key, so a second press after a lost answer repeats
 * the request instead of starting another; a changed body gets a new one, and so does the next one after `settle`
 * (called when the server accepted it). Independent rows can each keep a pending key in their own slot.
 */
export function useIdempotencyKey(prefix = "") {
  const pending = useRef(new Map<string, { body: string; key: string }>());
  const keyFor = useCallback((body: string, slot = "") => {
    const last = pending.current.get(slot);
    if (last?.body === body) return last.key;
    const key = `${prefix}${randomId()}`;
    pending.current.set(slot, { body, key });
    return key;
  }, [prefix]);
  const settle = useCallback((slot = "", key?: string) => {
    if (key === undefined || pending.current.get(slot)?.key === key) pending.current.delete(slot);
  }, []);
  return { keyFor, settle };
}
