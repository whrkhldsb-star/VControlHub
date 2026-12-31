"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { registerActiveWork } from "@/lib/forms/active-work-guard";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { withRateLimitRetry } from "./rate-limit-retry";
import { useShareResults, type CreatedLink, type ShareValidity } from "./use-share-results";
import { useStorageUploads } from "./storage-upload-provider";
import type { UploadRequest } from "./storage-upload-queue";

type UploadedFile = { id: string; nodeId: string; path: string };
type ShareResult = { file: UploadedFile; share?: ShareValidity; url?: string; error?: string; waiting?: boolean };

function useShareTasks(userId: string, teamId: string | null) {
  const queue = useStorageUploads();
  const [pending, setPending] = useState<string[]>([]);
  const [links, setLinks] = useShareResults<ShareResult>();
  const running = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const requests = running.current;
    return () => {
      for (const request of requests.values()) request.abort();
    };
  }, []);

  const publish = useCallback(async (file: UploadedFile) => {
    if (running.current.has(file.id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current.set(file.id, controller);
    const finish = registerActiveWork("upload", 1);
    const show = (result: ShareResult) => setLinks(current => [result, ...current.filter(item => item.file.id !== file.id)]);
    show({ file });
    try {
      // Only a 429 confirms the request did not create a link. Leave any other retry to the owner.
      const { token, share } = await withRateLimitRetry(
        () => api.post<CreatedLink>("/api/share-links", {
          storageNodeId: file.nodeId, path: file.path, entryType: "FILE", quick: true,
        }, { signal, expectedUserId: userId, expectedTeamId: teamId }),
        { signal, onWait: () => show({ file, waiting: true }), onResume: () => show({ file }) },
      );
      show({ file, share, url: `${window.location.origin}/share/${token}` });
    } catch (cause) {
      if (!signal.aborted) show({ file, error: getErrorMessage(cause, "") });
    } finally {
      running.current.delete(file.id);
      finish();
    }
  }, [userId, teamId, setLinks]);

  useEffect(() => {
    if (!pending.length) return;
    const tracked = new Set(pending);
    const check = () => {
      // The queue also carries private drive uploads. Only watch IDs from the quick share panel.
      const uploads = new Map(queue.getSnapshot().map(item => [item.id, item]));
      const finished = new Set<string>();
      for (const id of tracked) {
        const item = uploads.get(id);
        if (item && item.state !== "success" && item.state !== "cancelled") continue;
        tracked.delete(id);
        finished.add(id);
        if (item?.state === "success") void publish({ id, nodeId: item.nodeId, path: item.path });
      }
      if (finished.size) setPending(current => current.filter(id => !finished.has(id)));
    };
    const unsubscribe = queue.subscribe(check);
    check();
    return unsubscribe;
  }, [queue, pending, publish]);

  function enqueue(files: UploadRequest[], nodeId: string) {
    const ids = queue.enqueue(files.map(file => ({ ...file, quickShare: true })), nodeId);
    setPending(current => [...ids, ...current]);
  }

  function hideLinks() {
    setLinks(current => current.filter(result => !result.url));
  }

  return { queue, enqueue, pending, links, retry: publish, hideLinks };
}

const Context = createContext<ReturnType<typeof useShareTasks> | null>(null);

/** Lives with the account and customer upload queue. Links survive internal navigation, in memory only. */
export function QuickShareProvider({ userId, teamId, children }: { userId: string; teamId: string | null; children: ReactNode }) {
  const tasks = useShareTasks(userId, teamId);
  return <Context.Provider value={tasks}>{children}</Context.Provider>;
}

export function useQuickShares() {
  const tasks = useContext(Context);
  if (!tasks) throw new Error("QuickShareProvider is missing");
  return tasks;
}
