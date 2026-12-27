import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n/provider";
import { ThemeProvider } from "@/lib/theme/provider";
import type { PublicBoardResponse, PublicNode } from "@/lib/public-status/types";
import { PublicBoardClient } from "../public-board-client";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/status", useSearchParams: () => null }));

const now = "2026-10-13T12:00:00.000Z";

function node(id: string, name: string, overrides: Partial<PublicNode> = {}): PublicNode {
  return {
    id,
    name,
    group: "Asia",
    region: "Tokyo",
    countryCode: "JP",
    tags: ["prod"],
    note: null,
    status: "online",
    offlineReason: null,
    metricsStale: false,
    metricsAt: "2026-10-13T11:59:30.000Z",
    checkedAt: "2026-10-13T11:59:30.000Z",
    heartbeatAt: null,
    reportIntervalSeconds: 300,
    metrics: {
      cpu: { usage: 23.5, cores: 4 },
      memory: { usage: 61, usedBytes: 2 * 1024 ** 3, totalBytes: 4 * 1024 ** 3, swapUsage: null },
      disk: { usage: 47, usedBytes: 20 * 1024 ** 3, totalBytes: 40 * 1024 ** 3 },
      network: { rxBytesPerSecond: 1_572_864, txBytesPerSecond: 524_288, rateWindowSeconds: 300 },
    },
    system: null,
    billing: null,
    ...overrides,
  };
}

function board(nodes: PublicNode[], overrides: Partial<PublicBoardResponse> = {}): PublicBoardResponse {
  return {
    site: { title: "Example Status", description: "Our nodes", announcement: "Maintenance on Saturday", defaultView: "cards", refreshSeconds: 15, accent: "default", metrics: ["cpu", "memory", "disk", "network"], showPlatformStatus: true },
    platform: { overall: "healthy" },
    summary: {
      total: nodes.length, online: nodes.filter((n) => n.status === "online").length, offline: nodes.filter((n) => n.status === "offline").length,
      stale: 0, unknown: 0, maintenance: 0, groups: [{ name: "Asia", total: nodes.length, online: nodes.length }], regions: [{ name: "Tokyo", total: nodes.length, online: nodes.length }], countries: [{ name: "JP", total: nodes.length, online: nodes.length }],
      rxBytesPerSecond: 1_572_864, txBytesPerSecond: 524_288, rateNodes: 1, periodRxBytes: null, periodTxBytes: null, lastSampleAt: "2026-10-13T11:59:30.000Z", truncated: false,
    },
    query: { q: "", group: "", status: "all", sort: "default", dir: "asc", page: 1, pageSize: 24 },
    filteredTotal: nodes.length,
    totalPages: 1,
    nodes,
    generatedAt: now,
    ...overrides,
  };
}

function renderBoard(initial: PublicBoardResponse, props: { preview?: boolean; signedIn?: boolean; canManageBoard?: boolean } = {}) {
  return render(
    <ThemeProvider initialTheme="dark">
      <I18nProvider initialLocale="en">
        <PublicBoardClient initial={initial} preview={props.preview ?? false} signedIn={props.signedIn ?? false} canManageBoard={props.canManageBoard} />
      </I18nProvider>
    </ThemeProvider>,
  );
}

describe("PublicBoardClient", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/status");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders site text, summary and cards with IEC units and no hidden categories", () => {
    renderBoard(board([node("aaaaaaaaaaaa", "Tokyo 1")]));
    expect(screen.getByRole("heading", { level: 1, name: "Example Status" })).toBeInTheDocument();
    expect(screen.getByText("Maintenance on Saturday")).toBeInTheDocument();
    expect(screen.getByText(/Management platform: operational/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Tokyo 1" })).toHaveAttribute("href", "/status/nodes/aaaaaaaaaaaa");
    expect(screen.getAllByText(/1\.50 MiB\/s/).length).toBeGreaterThan(0);
    // Traffic/latency/uptime were not published: no labels for them on the card.
    expect(screen.queryByText("TCP latency")).toBeNull();
    expect(screen.queryByText("Traffic this month")).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login?next=%2F");
    // Sorting options only include published metrics.
    const sort = screen.getByLabelText("Sort") as HTMLSelectElement;
    expect([...sort.options].map((o) => o.value)).toEqual(["default", "name", "cpu", "memory", "disk", "network", "status"]);
  });

  it("counts the places of the servers, and leaves the count out where nobody has named one", () => {
    const placed = board([node("a", "Alpha")]);
    const { unmount } = renderBoard(placed);
    expect(screen.getByText("Regions")).toBeInTheDocument();
    unmount();
    renderBoard({ ...placed, summary: { ...placed.summary, regions: [], countries: [] } });
    expect(screen.queryByText("Regions")).not.toBeInTheDocument();
    expect(screen.getByText("Live throughput")).toBeInTheDocument();
  });

  it("offers a signed-in administrator the board's settings, and nobody else", () => {
    const { unmount } = renderBoard(board([node("a", "Alpha")]), { signedIn: true, canManageBoard: true });
    expect(screen.getByRole("link", { name: "Status board settings" })).toHaveAttribute("href", "/public-status");
    unmount();
    renderBoard(board([node("a", "Alpha")]), { signedIn: true });
    expect(screen.queryByRole("link", { name: "Status board settings" })).not.toBeInTheDocument();
  });

  it("never shows zeros for a node without samples", () => {
    renderBoard(board([node("bbbbbbbbbbbb", "Fresh", { status: "unknown", metricsAt: null, checkedAt: null, metrics: {} })]));
    expect(screen.getAllByText("Not sampled yet").length).toBeGreaterThan(0);
    expect(screen.queryByText("0%")).toBeNull();
  });

  it("links cards and table entries back to the same filtered page, including preview", async () => {
    const user = userEvent.setup();
    const initial = board([node("aaaaaaaaaaaa", "Tokyo 1")], { totalPages: 3 });
    initial.query = { ...initial.query, q: "Tokyo 1", group: "Asia", status: "online", sort: "name", dir: "desc", page: 2, pageSize: 12 };
    const search = "?q=Tokyo+1&group=Asia&status=online&sort=name&dir=desc&page=2&pageSize=12&preview=1";
    window.history.replaceState(null, "", `/status${search}`);
    renderBoard(initial, { preview: true });
    const link = () => screen.getByRole("link", { name: "Tokyo 1" });
    expect(link()).toHaveAttribute("href", `/status/nodes/aaaaaaaaaaaa${search}`);
    await user.click(screen.getByRole("button", { name: "Table" }));
    expect(link()).toHaveAttribute("href", `/status/nodes/aaaaaaaaaaaa${search}`);
  });

  it("switches to the table view and remembers it locally", async () => {
    const user = userEvent.setup();
    renderBoard(board([node("aaaaaaaaaaaa", "Tokyo 1")]));
    await user.click(screen.getByRole("button", { name: "Table" }));
    const region = screen.getByRole("region", { name: "Public servers" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toContainElement(screen.getByRole("table", { name: "Public servers" }));
    expect(screen.getByRole("rowheader", { name: /Tokyo 1/ })).toContainElement(screen.getByRole("link", { name: "Tokyo 1" }));
    expect(window.localStorage.getItem("vch.publicStatus.view")).toBe("table");
  });

  it("advances twice when page two is still loading and ignores its late response", async () => {
    const user = userEvent.setup();
    const initial = board([node("a", "First")], { filteredTotal: 49, totalPages: 3 });
    const response = (page: number, name: string) => Response.json({
      ...initial, query: { ...initial.query, page }, nodes: [node(String(page), name)],
    });
    const second = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(second.promise).mockResolvedValueOnce(response(3, "Third"));
    renderBoard(initial);
    const next = screen.getByRole("button", { name: "Next" });
    await user.click(next);
    expect(window.location.search).toContain("page=2");
    await user.click(next);
    expect(window.location.search).toContain("page=3");
    expect(await screen.findByRole("link", { name: "Third" })).toBeVisible();
    await act(async () => second.resolve(response(2, "Second")));
    expect(screen.getByText("Page 3 of 3")).toBeVisible();
    expect(next).toBeDisabled();
  });

  it("searches through the URL and the public API only", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ...board([node("aaaaaaaaaaaa", "Tokyo 1")]), filteredTotal: 0, nodes: [] }), { status: 200 }));
    renderBoard(board([node("aaaaaaaaaaaa", "Tokyo 1")]));
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "osaka");
    await waitFor(() => expect(window.location.search).toContain("q=osaka"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const url = String(fetchMock.mock.calls.at(-1)?.[0]);
    expect(url).toMatch(/^\/api\/status\/board\?/);
    expect(url).toContain("q=osaka");
    await waitFor(() => expect(screen.getByText("No server matches these filters.")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(window.location.search).not.toContain("q="));
  });

  it("shows an empty board message and an admin hint in preview", () => {
    const { unmount } = renderBoard(board([]));
    expect(screen.getByText("No public servers yet")).toBeInTheDocument();
    unmount();
    renderBoard(board([]), { preview: true, signedIn: true });
    expect(screen.getByRole("note")).toHaveTextContent(/Guest preview/);
    expect(screen.getByText(/Status board settings/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
  });

  it("keeps the last data and offers a retry when an update fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
      renderBoard(board([node("aaaaaaaaaaaa", "Tokyo 1")]));
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Update failed/));
      expect(screen.getByRole("link", { name: "Tokyo 1" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the board was closed while viewing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
      renderBoard(board([node("aaaaaaaaaaaa", "Tokyo 1")]));
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/no longer public/));
    } finally {
      vi.useRealTimers();
    }
  });
});
