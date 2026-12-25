import { createElement as h } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicNodeDetailResponse } from "@/lib/public-status/types";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/status", useSearchParams: () => null }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("AW5 · browser state", () => {
  it("S5A-P2-11 · a history 404 unmounts previously visible node metrics", async () => {
    const { PublicNodeClient } = await import("@/app/status/nodes/[publicId]/public-node-client");
    const { ThemeProvider } = await import("@/lib/theme/provider");
    let withdraw!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { withdraw = resolve; }));
    vi.stubGlobal("fetch", fetcher);
    const generatedAt = new Date().toISOString();
    const initial: PublicNodeDetailResponse = { generatedAt, uptimeDays: null, availability: null,
      site: { title: "Fixture", description: "", announcement: "", defaultView: "cards", refreshSeconds: 15, accent: "default", metrics: ["cpu"], showPlatformStatus: false },
      node: { id: "cccccccccccc", name: "Withdrawn host", status: "online", region: null, countryCode: null, group: null, tags: [], note: null,
        offlineReason: null, metricsStale: false, heartbeatAt: null, metricsAt: generatedAt, checkedAt: generatedAt, reportIntervalSeconds: 60, billing: null, system: null, metrics: { cpu: { usage: 67, cores: 4 } } } };
    render(h(ThemeProvider, { children: h(PublicNodeClient, { initial, initialRange: "24h", signedIn: false, preview: false }) }));
    expect(screen.getByRole("heading", { name: "Withdrawn host" })).toBeVisible();
    expect(screen.getByText(/67(?:\.0)?%/)).toBeVisible();
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/history?"), expect.anything()));
    await act(async () => withdraw(new Response("{}", { status: 404 })));
    expect(await screen.findByRole("alert")).toHaveTextContent("publicStatus.nodeGone");
    expect(screen.queryByText(/Withdrawn host|67(?:\.0)?%/)).toBeNull();
  });
});
