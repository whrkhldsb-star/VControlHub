"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/ui/clipboard";

type CopyTarget = { key?: string };
type CopyFeedback = CopyTarget & { outcome: "copied" | "failed" };

/** A browser write cannot be cancelled. Finish it before starting the next still-current copy. */
export function useClipboardWriter() {
  const writing = useRef<Promise<boolean> | null>(null);
  return useCallback(async (text: string, isCurrent: () => boolean) => {
    while (writing.current) await writing.current;
    if (!isCurrent()) return false;
    writing.current = copyText(text).catch(() => false);
    const copied = await writing.current;
    writing.current = null;
    return copied;
  }, []);
}

/** Keep only a row key and the outcome. The copied value may be a one-time secret. */
export function useCopyFeedback(successDurationMs?: number) {
  const [feedback, setFeedback] = useState<CopyFeedback | null>(null);
  const active = useRef<CopyTarget | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const write = useClipboardWriter();

  const cancel = useCallback(() => {
    active.current = null;
    clearTimeout(timer.current);
  }, []);
  useEffect(() => cancel, [cancel]);

  // A replacement for one row need not interrupt a copy of another row.
  const clear = useCallback((key?: string) => {
    if (key !== undefined && active.current?.key !== key) return;
    cancel();
    setFeedback(null);
  }, [cancel]);

  const copy = async (text: string, key?: string) => {
    clear();
    const request = { key };
    active.current = request;
    const isCurrent = () => active.current === request;
    const copied = await write(text, isCurrent);
    if (!isCurrent()) return;
    setFeedback({ key, outcome: copied ? "copied" : "failed" });
    if (copied && successDurationMs) timer.current = setTimeout(clear, successDurationMs);
  };

  return { copy, feedback, clear };
}
