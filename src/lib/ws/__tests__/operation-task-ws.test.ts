import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetWsClientStoreForTests,
  useWsClientSnapshot,
  useOperationTasksLiveSignal,
} from "../ws-client-store";

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(payload: string) {
    this.sent.push(payload);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  fakeOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  fakeMessage(data: string) {
    this.onmessage?.({ data });
  }
}

describe("ws-client-store shared single socket (R20 Item 4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    resetWsClientStoreForTests();
  });

  afterEach(() => {
    resetWsClientStoreForTests();
    vi.useRealTimers();
  });

  it("coalesces bursts per subscriber, uses the latest callback and drops timers on unmount", () => {
    const initial = vi.fn();
    const updated = vi.fn();
    const list = renderHook(callback => useOperationTasksLiveSignal(callback, 300), { initialProps: initial });
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.fakeOpen());
    const push = () => socket.fakeMessage(JSON.stringify({ type: "operation_tasks:updated" }));
    act(() => { for (let i = 0; i < 50; i++) push(); });
    list.rerender(updated);
    act(() => vi.advanceTimersByTime(300));
    expect(initial).not.toHaveBeenCalled();
    expect(updated).toHaveBeenCalledOnce();
    act(push);
    list.unmount();
    act(() => vi.advanceTimersByTime(300));
    expect(updated).toHaveBeenCalledOnce();
  });

  it("reuses ONE WebSocket across NotificationBell and /operation-tasks and closes only when last subscriber unmounts", () => {
    const onTasksUpdated = vi.fn();

    const bell = renderHook(() => useWsClientSnapshot());
    const tasks = renderHook(() => useOperationTasksLiveSignal(onTasksUpdated));

    expect(FakeWebSocket.instances).toHaveLength(1);
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.fakeOpen());

    expect(bell.result.current.connected).toBe(true);
    expect(tasks.result.current.connected).toBe(true);

    act(() => socket.fakeMessage(JSON.stringify({ type: "operation_tasks:updated" })));
    expect(onTasksUpdated).toHaveBeenCalledTimes(1);

    act(() => socket.fakeMessage(JSON.stringify({ type: "unread_count", count: 4, asOfUs: 100 })));
    expect(bell.result.current.unreadCount).toBe(4);

    // Unmounting /operation-tasks keeps the shared socket alive for NotificationBell.
    tasks.unmount();
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);

    // Unmounting the last subscriber closes the socket cleanly.
    bell.unmount();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });
});
