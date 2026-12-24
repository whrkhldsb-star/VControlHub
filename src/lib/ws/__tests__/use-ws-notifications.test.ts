import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  fakeClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

function installFakeWebSocket() {
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  FakeWebSocket.instances = [];
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeWebSocket();
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => "vcontrolhub_session=cookie-token-abc",
  });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => "",
  });
});

import { useWsClientSnapshot } from "@/lib/ws/ws-client-store";

describe("useWsClientSnapshot", () => {
  it("starts with default values", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    expect(result.current.connected).toBe(false);
    expect(result.current.lastNotification).toBeNull();
    expect(result.current.unreadCount).toBe(0);
  });

  it("opens a same-origin ws:// connection without putting the session token in the query string", () => {
    renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    expect(ws.url).toMatch(/ws:\/\/[^/]+\/ws$/);
    expect(ws.url).not.toContain("token=");
  });

  it("flips connected to true on ws open and false on close", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());
    expect(result.current.connected).toBe(true);
    act(() => ws.fakeClose());
    expect(result.current.connected).toBe(false);
  });

  it("parses notification and unread_count messages", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());

    act(() =>
      ws.fakeMessage(
        JSON.stringify({
          type: "notification",
          data: {
            id: "n1",
            title: "t",
            message: "m",
            createdAt: "2025-01-15T03:30:45Z",
          },
        }),
      ),
    );
    expect(result.current.lastNotification?.id).toBe("n1");

    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 7 })));
    expect(result.current.unreadCount).toBe(7);

  });

  it("needs a valid count on each connection, including an authoritative zero", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    const first = FakeWebSocket.instances.at(-1)!;
    act(() => first.fakeOpen());
    act(() => first.fakeMessage(JSON.stringify({ type: "unread_count", count: -1 })));
    expect(result.current).toMatchObject({ connected: true, hasInitialCount: false });
    act(() => first.fakeMessage(JSON.stringify({ type: "unread_count", count: 0, asOfUs: 10 })));
    expect(result.current).toMatchObject({ unreadCount: 0, hasInitialCount: true });
    act(() => first.fakeClose());
    expect(result.current.hasInitialCount).toBe(false);
    act(() => vi.advanceTimersByTime(30_000));
    const second = FakeWebSocket.instances.at(-1)!;
    expect(second).not.toBe(first);
    act(() => second.fakeOpen());
    act(() => first.fakeMessage(JSON.stringify({ type: "unread_count", count: 5, asOfUs: 20 })));
    expect(result.current).toMatchObject({ connected: true, hasInitialCount: false });
    act(() => second.fakeMessage(JSON.stringify({ type: "unread_count", count: 4, asOfUs: 30 })));
    expect(result.current).toMatchObject({ unreadCount: 4, hasInitialCount: true });
  });

  it("keeps the newest unread count when an older one arrives later", () => {
    // Mark-all-read counted 0, then a new notification counted 1; the 0 was
    // delivered last and hid the new notification's badge.
    const { result } = renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());
    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 1, asOfUs: 2_000 })));
    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 0, asOfUs: 1_000 })));
    expect(result.current.unreadCount).toBe(1);
    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 0, asOfUs: 3_000 })));
    expect(result.current.unreadCount).toBe(0);
  });

  it("orders decimal microsecond stamps beyond the safe integer range", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());
    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 1, asOfUs: "9007199254740993" })));
    act(() => ws.fakeMessage(JSON.stringify({ type: "unread_count", count: 0, asOfUs: "9007199254740992" })));
    expect(result.current.unreadCount).toBe(1);
  });

  it("ignores non-JSON messages without throwing", () => {
    const { result } = renderHook(() => useWsClientSnapshot());
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());
    expect(() => act(() => ws.fakeMessage("not json"))).not.toThrow();
    expect(result.current.lastNotification).toBeNull();
  });

  it("reconnects after onclose via a 3s timer", () => {
    renderHook(() => useWsClientSnapshot());
    const initialCount = FakeWebSocket.instances.length;
    const ws = FakeWebSocket.instances.at(-1)!;
    act(() => ws.fakeOpen());
    act(() => ws.fakeClose());
    act(() => vi.advanceTimersByTime(3000));
    expect(FakeWebSocket.instances.length).toBe(initialCount + 1);
  });
});
