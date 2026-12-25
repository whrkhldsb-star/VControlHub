import { createRef } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { instruction } from "@/lib/rdp/protocol";
import { RemoteDesktopPanel, type RemoteDesktopPanelHandle } from "../../remote-desktop-panel";

vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

// The API client, Guacamole and the tunnel are real: only what the browser does is stubbed.
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url: string) { Socket.instances.push(this); }
  sent() { return this.send.mock.calls.map(([data]) => String(data)).join(""); }
}
let visibility: DocumentVisibilityState = "visible";
const ticket = () => Promise.resolve(new Response(JSON.stringify({ token: "test-ticket", path: "/rdp" }), { status: 200 }));
const offline = () => Promise.reject(new TypeError("Failed to fetch"));

beforeAll(async () => { await import("guacamole-common-js"); });
beforeEach(() => {
  Socket.instances = [];
  visibility = "visible";
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(ticket));
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(new Proxy({}, {
    get: (_target, key) => key === "getImageData" ? () => ({ data: new Uint8ClampedArray(4) }) : vi.fn(),
  }) as CanvasRenderingContext2D);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const last = () => Socket.instances.at(-1)!;
/** The gateway lets the browser into the desktop: its name, its size and a first frame. */
const shows = (socket: Socket) => act(() => { socket.onopen?.(); socket.onmessage?.({ data: instruction("", "$desktop") + instruction("size", "0", "800", "600") + instruction("sync", "1") }); });
const overlay = () => screen.queryByTestId("rdp-overlay");
const desktops = () => screen.getByRole("group", { name: "rdp.display" }).children;

async function open(steadyFor = 15_000) {
  const handle = createRef<RemoteDesktopPanelHandle>();
  render(<RemoteDesktopPanel ref={handle} serverId="s" serverName="win" host="192.0.2.1" visible onClose={vi.fn()} />);
  await after(0);
  shows(last());
  for (let passed = 0; passed < steadyFor; passed += 5_000) { act(() => last().onmessage?.({ data: instruction("nop") })); await after(5_000); }
  return { handle, socket: last() };
}

describe("a remote desktop whose connection drops", () => {
  it("is back half a second later, its last picture in sight all the while", async () => {
    const { socket } = await open();
    expect(overlay()).toBeNull();
    const before = desktops()[0]!;
    act(() => { socket.onclose?.(); });
    expect(overlay()).toHaveTextContent("rdp.status.reconnecting");
    expect([...desktops()]).toEqual([before]);
    expect(before).toHaveAttribute("inert");
    await after(500);
    expect(Socket.instances).toHaveLength(2);
    // The new connection has shown nothing yet: the old picture is still there.
    expect(before.isConnected).toBe(true);
    shows(last());
    expect(before.isConnected).toBe(false);
    expect(screen.getByRole("application")).toBeVisible();
    expect(overlay()).toBeNull();
  });

  it("does not say goodbye for a connection it lost, so the gateway keeps the desktop; closing the tab does", async () => {
    const { handle, socket } = await open();
    // Nothing came for 30 seconds: the page gives the connection up, though the socket still looks open.
    await after(30_000);
    expect(overlay()).toHaveTextContent("rdp.status.reconnecting");
    expect(socket.close).toHaveBeenCalled();
    expect(socket.sent()).not.toContain(instruction("disconnect"));
    await after(500);
    shows(last());
    act(() => handle.current!.endSession());
    expect(last().sent()).toContain(instruction("disconnect"));
  });

  it("is tried again at once when somebody looks at the page again or the network is back", async () => {
    const { socket } = await open();
    vi.mocked(fetch).mockImplementation(offline);
    act(() => { socket.onclose?.(); });
    // 0.5 s, 2 s and 4 s later without success; the next try is 8 seconds away.
    await after(7_000);
    const tries = vi.mocked(fetch).mock.calls.length;
    vi.mocked(fetch).mockImplementation(ticket);
    visibility = "hidden";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await after(0);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(tries);
    act(() => { window.dispatchEvent(new Event("online")); });
    await after(0);
    // Nobody looks at it yet.
    expect(vi.mocked(fetch).mock.calls).toHaveLength(tries);
    visibility = "visible";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await after(0);
    expect(Socket.instances).toHaveLength(2);
    shows(last());
    expect(overlay()).toBeNull();
  });

  it("stops after three minutes, and goes on when the network is back", async () => {
    const { socket } = await open();
    vi.mocked(fetch).mockImplementation(offline);
    act(() => { socket.onclose?.(); });
    await after(4 * 60_000);
    expect(overlay()).toHaveTextContent("rdp.error.connection");
    const tries = vi.mocked(fetch).mock.calls.length;
    await after(10 * 60_000);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(tries);
    vi.mocked(fetch).mockImplementation(ticket);
    act(() => { window.dispatchEvent(new Event("online")); });
    await after(0);
    expect(overlay()).toHaveTextContent("rdp.status.reconnecting");
    shows(last());
    expect(overlay()).toBeNull();
  });

  it("asks for a sign of life when somebody looks at it again, and does not wait half a minute for none", async () => {
    const { socket } = await open();
    socket.send.mockClear();
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(socket.sent()).toContain("4.ping");
    await after(4_900);
    act(() => { socket.onmessage?.({ data: instruction("nop") }); });
    await after(10_000);
    expect(overlay()).toBeNull();
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await after(5_000);
    expect(overlay()).toHaveTextContent("rdp.status.reconnecting");
  });

  it("is dialled ever more slowly while the server is off, though each try looks connected for a moment", async () => {
    const { socket } = await open();
    act(() => { socket.onclose?.(); });
    const refused = () => act(() => { last().onmessage?.({ data: instruction("error", "Windows RDP connection failed", "519") }); });
    for (const delay of [500, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      const before = Socket.instances.length;
      await after(delay - 1);
      expect(Socket.instances).toHaveLength(before);
      await after(1);
      expect(Socket.instances).toHaveLength(before + 1);
      shows(last());
      refused();
    }
  });

  it("says why when it never was one: a server that is off is not dialled on and on", async () => {
    await open(0);
    act(() => { last().onmessage?.({ data: instruction("error", "Windows RDP connection failed", "519") }); });
    expect(overlay()).toHaveTextContent("rdp.error.unreachable");
    await after(60_000);
    expect(Socket.instances).toHaveLength(1);
  });
});
