import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { get: getMock } }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { ShareAccessReport } from "../share-access-report";

const report = { range: { days: 30, action: "all" }, totals: { total: 4, view: 2, download: 1, passwordAttempt: 1, uniqueIps: 2 }, byShare: [{ shareId: "s1", name: "Report", path: "docs/report.pdf", total: 4, view: 2, download: 1, passwordAttempt: 1 }], logs: [] };

describe("ShareAccessReport", () => {
  beforeEach(() => { vi.clearAllMocks(); getMock.mockResolvedValue({ report }); });
  it("renders aggregate metrics and reloads filters", async () => {
    const user = userEvent.setup();
    render(<ShareAccessReport />);
    expect(await screen.findByText("Report")).toBeInTheDocument();
    expect(screen.getAllByText("4").length).toBeGreaterThan(0);
    await user.selectOptions(screen.getByLabelText("sharesPage.report.range"), "7");
    // The new range is read with a request the next filter change can abort.
    await waitFor(() => expect(getMock).toHaveBeenLastCalledWith(expect.stringContaining("days=7"), { signal: expect.any(AbortSignal) }));
    expect(screen.getByRole("link", { name: "sharesPage.report.export" })).toHaveAttribute("href", expect.stringContaining("format=csv"));
  });

  it("names the client of a visit, with what it sent in full on hover", async () => {
    const visit = (id: string, userAgent: string | null) => ({ id, action: "view", ip: "203.0.113.20", userAgent, accessedAt: "2026-12-23T01:00:00.000Z", share: { name: "Report", path: "docs/report.pdf" } });
    const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
    getMock.mockResolvedValue({ report: { ...report, logs: [visit("v1", chrome), visit("v2", "curl/8.5.0 (x86_64)"), visit("v3", null)] } });
    render(<ShareAccessReport />);
    expect(await screen.findByTitle(chrome)).toHaveTextContent("accountSecurity.devices.name");
    expect(screen.getByTitle("curl/8.5.0 (x86_64)")).toHaveTextContent(/^curl\/8\.5\.0$/);
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});
