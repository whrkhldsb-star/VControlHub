"use client";

import { useEffect, useEffectEvent } from "react";
import type { WsNotification } from "@/lib/notification/publisher";

export type InboxChange =
  | { kind: "arrival"; row: WsNotification }
  | { kind: "read"; id?: string }
  | { kind: "delete"; id: string; unread: boolean }
  | { kind: "clearRead" };

const listeners = new Set<(change: InboxChange) => void>();

/** One tab's inbox and bell apply the same committed writes. No history survives navigation. */
export function publishInboxChange(change: InboxChange) {
  for (const listener of listeners) listener(change);
}

export function useInboxChanges(receive: (change: InboxChange) => void) {
  const handle = useEffectEvent(receive);
  useEffect(() => {
    const listener = (change: InboxChange) => handle(change);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
}

export function updateInboxRows<T extends { id: string; isRead: boolean }>(rows: T[], change: Exclude<InboxChange, { kind: "arrival" }>) {
  if (change.kind === "clearRead") return rows.filter(row => !row.isRead);
  if (change.kind === "delete") return rows.filter(row => row.id !== change.id);
  return rows.map(row => !row.isRead && (!change.id || change.id === row.id) ? { ...row, isRead: true } : row);
}
