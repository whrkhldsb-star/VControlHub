/**
 * Shared, ref-counted single-socket browser WebSocket client for `/ws`.
 *
 * `NotificationBell` (mounted in the app shell) and `/operation-tasks` subscribe to
 * this store so the browser opens at most ONE same-origin cookie-authenticated `/ws`
 * connection per tab instead of burning two sockets per page load.
 *
 * Security invariants:
 * - Cookie-auth only (`/ws` with zero query-string token).
 * - Only reacts to payload-free `{ type: "operation_tasks:updated" }` invalidations.
 */
"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

import type { WsMessage, WsNotification } from "@/lib/notification/publisher";

export type WsClientSnapshot = {
  connected: boolean;
  /** This socket has delivered an authoritative unread count, including zero. */
  hasInitialCount: boolean;
  lastNotification: WsNotification | null;
  unreadCount: number;
};

const INITIAL_SNAPSHOT: WsClientSnapshot = {
  connected: false,
  hasInitialCount: false,
  lastNotification: null,
  unreadCount: 0,
};

type SnapshotListener = () => void;
type OperationTasksListener = () => void;

let snapshot: WsClientSnapshot = INITIAL_SNAPSHOT;
let ws: WebSocket | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let unreadAsOfUs = BigInt(0);
let refCount = 0;

const snapshotListeners = new Set<SnapshotListener>();
const operationTasksListeners = new Set<OperationTasksListener>();

function emitSnapshot(next: WsClientSnapshot) {
  snapshot = next;
  for (const listener of snapshotListeners) {
    listener();
  }
}

function clearTimers() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (refCount <= 0 || reconnectTimer !== null) return;
  const attempt = reconnectAttempt;
  reconnectAttempt = Math.min(attempt + 1, 20);
  const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (refCount > 0) connectSocket();
  }, delay);
}

function connectSocket() {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
  if (ws !== null || refCount <= 0) return;

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  // Cookie-auth only: server reads the HttpOnly session cookie on upgrade.
  const wsUrl = `${protocol}//${window.location.host}/ws`;

  try {
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      emitSnapshot({ ...snapshot, connected: true, hasInitialCount: false });
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 30_000);
    };

    socket.onmessage = (event) => {
      if (ws !== socket) return;
      try {
        const msg = JSON.parse(String(event.data)) as WsMessage;
        switch (msg.type) {
          case "notification":
            emitSnapshot({ ...snapshot, lastNotification: msg.data });
            break;
          case "unread_count":
            if (!Number.isSafeInteger(msg.count) || msg.count < 0) break;
            if (msg.asOfUs !== undefined) {
              const timestamp = BigInt(msg.asOfUs);
              if (timestamp < unreadAsOfUs) break;
              unreadAsOfUs = timestamp;
            }
            emitSnapshot({ ...snapshot, unreadCount: msg.count, hasInitialCount: true });
            break;
          case "operation_tasks:updated":
            for (const listener of [...operationTasksListeners]) {
              listener();
            }
            break;
        }
      } catch {
        // Ignore malformed frames
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      clearTimers();
      if (snapshot.connected) {
        emitSnapshot({ ...snapshot, connected: false, hasInitialCount: false });
      }
      scheduleReconnect();
    };

    socket.onerror = () => {
      socket.close();
    };
  } catch {
    ws = null;
    scheduleReconnect();
  }
}

function teardownSocket() {
  clearTimers();
  if (ws !== null) {
    const closing = ws;
    ws = null;
    closing.onopen = null;
    closing.onmessage = null;
    closing.onclose = null;
    closing.onerror = null;
    closing.close();
  }
  reconnectAttempt = 0;
  unreadAsOfUs = BigInt(0);
  snapshot = INITIAL_SNAPSHOT;
}

export function acquireWsClient(): () => void {
  refCount += 1;
  if (refCount === 1) {
    connectSocket();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refCount = Math.max(0, refCount - 1);
    if (refCount === 0) {
      teardownSocket();
    }
  };
}

export function subscribeWsSnapshot(listener: SnapshotListener): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

export function getWsSnapshot(): WsClientSnapshot {
  return snapshot;
}

export function getServerWsSnapshot(): WsClientSnapshot {
  return INITIAL_SNAPSHOT;
}

export function subscribeOperationTasksUpdated(listener: OperationTasksListener): () => void {
  operationTasksListeners.add(listener);
  return () => {
    operationTasksListeners.delete(listener);
  };
}

/**
 * Subscribe to the shared `/ws` connection state & notification snapshot.
 */
export function useWsClientSnapshot(): WsClientSnapshot {
  useEffect(() => acquireWsClient(), []);
  return useSyncExternalStore(subscribeWsSnapshot, getWsSnapshot, getServerWsSnapshot);
}

/**
 * Subscribe to payload-free `operation_tasks:updated` signals over the shared
 * `/ws` socket, returning live `connected` status. Polling pages can coalesce a burst into
 * one read and let their visibility listener reconcile updates received in the background.
 */
export function useOperationTasksLiveSignal(onUpdated: () => void, coalesceMs = 0): { connected: boolean } {
  const onUpdatedRef = useRef(onUpdated);
  useEffect(() => {
    onUpdatedRef.current = onUpdated;
  });

  useEffect(() => {
    const release = acquireWsClient();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeOperationTasksUpdated(() => {
      if (coalesceMs <= 0) return onUpdatedRef.current();
      if (timer !== undefined || document.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        timer = undefined;
        if (document.visibilityState !== "hidden") onUpdatedRef.current();
      }, coalesceMs);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
      release();
    };
  }, [coalesceMs]);

  const state = useSyncExternalStore(subscribeWsSnapshot, getWsSnapshot, getServerWsSnapshot);
  return { connected: state.connected };
}

/** Test-only helper to guarantee clean module state between isolated test cases. */
export function resetWsClientStoreForTests(): void {
  refCount = 0;
  snapshotListeners.clear();
  operationTasksListeners.clear();
  teardownSocket();
}
