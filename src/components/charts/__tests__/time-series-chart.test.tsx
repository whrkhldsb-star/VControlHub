import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { TimeSeriesChart } from "../time-series-chart";

afterEach(() => vi.unstubAllGlobals());

it("fits long timestamps to the plot on resize and retains the original data table", async () => {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const points = [0, 1, 2, 3].map(t => ({ t, v: t }));
  render(<TimeSeriesChart
    ariaLabel="CPU" from={0} to={3} series={[{ key: "cpu", label: "CPU", color: "blue", points }]}
    formatY={String} formatX={time => `12/1${Math.floor(time)} 15:42`}
    emptyLabel="No readings" timeLabel="Time" tableLabel="Data"
  />);
  const chart = screen.getByRole("img", { name: "CPU" });
  const ticks = () => within(chart).getAllByText(/15:42/);
  expect(ticks()).toHaveLength(4);
  function measure(width: number) {
    Object.defineProperty(chart.parentElement, "clientWidth", { configurable: true, value: width });
    act(resize);
  }
  measure(333);
  expect(ticks()).toHaveLength(3);
  expect(ticks().at(-1)).toHaveTextContent("12/13 15:42");
  measure(260);
  expect(ticks()).toHaveLength(2);
  fireEvent.click(screen.getByText("Data"));
  expect(within(await screen.findByRole("table")).getAllByText(/15:42/)).toHaveLength(4);
  measure(640);
  expect(ticks()).toHaveLength(4);
});
