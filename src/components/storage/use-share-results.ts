"use client";

import { useEffect, useState } from "react";

export type ShareValidity = { id: string; expiresAt: string | null };
export type CreatedLink = { token: string; share: ShareValidity; indexing?: { partial?: boolean } };

const CHANNEL = "vch-share-validity";
type Change = { id: string; expiresAt?: string | null };

function openChannel() {
  try {
    return window.BroadcastChannel ? new BroadcastChannel(CHANNEL) : null;
  } catch {
    return null;
  }
}

/** Only the ID and new expiry travel between tabs. An omitted expiry withdraws the link. */
export function announceShareChange(id: string, expiresAt?: string | null) {
  const detail: Change = { id, expiresAt };
  window.dispatchEvent(new CustomEvent(CHANNEL, { detail }));
  const channel = openChannel();
  channel?.postMessage(detail);
  channel?.close();
}

/** A one-time URL lives only in memory and only for the lifetime of its share. */
export function useShareResults<T extends { share?: ShareValidity }>() {
  const [results, setResults] = useState<T[]>([]);
  const listening = results.some(result => result.share);
  useEffect(() => {
    if (!listening) return;
    const update = ({ id, expiresAt }: Change) => {
      setResults(current => {
        if (!current.some(result => result.share?.id === id)) return current;
        if (expiresAt === undefined) return current.filter(result => result.share?.id !== id);
        return current.map(result => result.share?.id === id ? { ...result, share: { ...result.share, expiresAt } } : result);
      });
    };
    const local = (event: Event) => update((event as CustomEvent<Change>).detail);
    window.addEventListener(CHANNEL, local);
    const channel = openChannel();
    if (channel) channel.onmessage = (event: MessageEvent<Change>) => update(event.data);
    return () => {
      channel?.close();
      window.removeEventListener(CHANNEL, local);
    };
  }, [listening]);

  useEffect(() => {
    const expiry = (item: T) => item.share?.expiresAt ? Date.parse(item.share.expiresAt) : Infinity;
    const next = results.reduce((earliest, item) => Math.min(earliest, expiry(item)), Infinity);
    if (!Number.isFinite(next)) return;
    const delay = () => Math.min(Math.max(0, next - Date.now()), 2_147_483_647);
    function schedule() {
      clearTimeout(timer);
      const now = Date.now();
      if (next <= now) setResults(current => current.filter(item => expiry(item) > now));
      else timer = setTimeout(schedule, delay());
    }
    let timer = setTimeout(schedule, delay());
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [results]);
  return [results, setResults] as const;
}
