"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isAbortError } from "@/lib/errors/adapters";

import { apiRequest } from "./api-client";
import { readRefusal } from "./error-message";
import { readTextPrefix } from "./read-text-prefix";

type TextResourceState = {
  content: string | null;
  /** True when only the first `maxBytes` were read. */
  truncated: boolean;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
};

type Options = {
  href: string;
  fetcher?: typeof fetch;
  errorMessage?: (status: number) => string;
  getErrorMessage?: (error: unknown) => string;
  /** Read at most this many bytes (the rest of the download is cancelled). */
  maxBytes?: number;
};

const defaultStatusError = (status: number) => `Request failed (${status})`;
/** The app's own request helper, with the response as it comes: a request without an answer is worded there. */
const appFetcher = ((input: RequestInfo | URL, init?: RequestInit) => apiRequest<Response>(input, { ...init, raw: true })) as typeof fetch;
const defaultResourceError = (error: unknown) => error instanceof Error ? error.message : "Request failed";

/** Fetch a text resource while cancelling obsolete URL loads and unmount work. */
export function useAbortableTextResource({
  href,
  fetcher = appFetcher,
  errorMessage = defaultStatusError,
  getErrorMessage = defaultResourceError,
  maxBytes,
}: Options): TextResourceState {
  const [content, setContent] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadedHrefRef = useRef<string | null>(null);
  const requestRef = useRef(0);
  const fetcherRef = useRef(fetcher);
  const errorMessageRef = useRef(errorMessage);
  const getErrorMessageRef = useRef(getErrorMessage);

  useEffect(() => {
    fetcherRef.current = fetcher;
    errorMessageRef.current = errorMessage;
    getErrorMessageRef.current = getErrorMessage;
  }, [errorMessage, fetcher, getErrorMessage]);

  const reload = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    // A different file: the previous content stayed on screen while this one loaded.
    if (loadedHrefRef.current !== null && loadedHrefRef.current !== href) {
      setContent(null);
      setTruncated(false);
    }
    try {
      const currentFetcher = fetcherRef.current;
      const response = await currentFetcher(href, { signal: controller.signal });
      // The server says why it refused (no grant on this folder, file gone); the status alone does not.
      if (!response.ok) throw new Error((await readRefusal(response)) || errorMessageRef.current(response.status));
      const next = maxBytes === undefined
        ? { text: await response.text(), truncated: false }
        : await readTextPrefix(response, maxBytes);
      if (requestId !== requestRef.current) return;
      loadedHrefRef.current = href;
      setContent(next.text);
      setTruncated(next.truncated);
    } catch (cause) {
      if (isAbortError(cause)) return;
      if (requestId !== requestRef.current) return;
      setContent(null);
      setError(getErrorMessageRef.current(cause));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [href, maxBytes]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void reload(); }, 0);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [reload]);

  return { content, truncated, loading, error, reload };
}
