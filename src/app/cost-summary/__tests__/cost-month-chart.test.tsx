import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { CostMonthChart } from "../cost-month-chart";

const history = [["2025-11", "0.00"], ["2025-12", "150.00"], ["2026-01", "-50.00"], ["2026-02", "75.00"]].map(([month, totalAmount]) => ({ month: month!, totalAmount: totalAmount! }));
const chart = (rows = history, onSelect = vi.fn()) => <CostMonthChart history={rows} month="2026-02" currency="CNY" localeTag="zh-CN" onSelect={onSelect} />;

describe("CostMonthChart", () => {
  it("says what each month cost, which cost the most, and opens the month one chooses", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(chart(history, onSelect));
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "2025年11月：¥0.00", "2025年12月：¥150.00", "2026年1月：-¥50.00", "2026年2月：¥75.00",
    ]);
    expect(screen.getByText("2025年11月至2026年2月合计 ¥175.00，最多的是 2025年12月（¥150.00）。点击某个月可查看它的明细。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /2026年2月/ })).toHaveAttribute("aria-current", "true");
    await user.click(screen.getByRole("button", { name: /2025年12月/ }));
    expect(onSelect).toHaveBeenCalledWith("2025-12");
  });

  it("draws charges above the line and credits below it, inside the same height", () => {
    const { container } = render(chart());
    const bars = Array.from(container.querySelectorAll<HTMLElement>("[style*='height']"), (bar) => [bar.style.top, bar.style.height]);
    // 150 above and 50 below: the line lies at three quarters.
    expect(bars).toEqual([["0%", "max(3px, 75%)"], ["75%", "max(3px, 25%)"], ["37.5%", "max(3px, 37.5%)"]]);
  });

  it("draws nothing while there is only one month to look at", () => {
    const { container } = render(chart([{ month: "2026-01", totalAmount: "0.00" }, { month: "2026-02", totalAmount: "75.00" }]));
    expect(container.querySelector("section")).toBeNull();
  });
});
