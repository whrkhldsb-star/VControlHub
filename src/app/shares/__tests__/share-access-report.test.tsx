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
});
