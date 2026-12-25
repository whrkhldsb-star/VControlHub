import { createElement as h } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("AW5 · browser state", () => {
  it("S5B-P2-13 · the first capacity request uses configured defaults; only a user selection overrides the horizon", async () => {
    const { CapacityForecastPanel } = await import("@/app/vps-status/capacity-forecast-panel");
    const fetcher = vi.fn((url: string) => Promise.resolve(Response.json({ servers: [], summary: { horizonDays: url.includes("?") ? 30 : 21,
      windowHours: 240, serverCount: 0, forecastable: 0, insufficientData: 0, worstRisk: "ok", byRisk: { critical: 0, warning: 0 } } })));
    vi.stubGlobal("fetch", fetcher); render(h(CapacityForecastPanel));
    await waitFor(() => expect(screen.getByRole("combobox")).toHaveValue("21"));
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/health/capacity"]);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "30" } });
    await waitFor(() => expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/health/capacity", "/api/health/capacity?horizonDays=30"]));
  });
});
