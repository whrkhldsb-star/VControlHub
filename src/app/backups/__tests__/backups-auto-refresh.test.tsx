import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { BackupsAutoRefresh } from "../backups-auto-refresh";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("BackupsAutoRefresh (S4-P2-11)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockReset();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-reads the page every few seconds while a backup is queued or running", () => {
    render(<BackupsAutoRefresh active intervalMs={5_000} />);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("does nothing when every record is finished, and stops with the last running one", () => {
    const view = render(<BackupsAutoRefresh active={false} intervalMs={5_000} />);
    vi.advanceTimersByTime(30_000);
    expect(refresh).not.toHaveBeenCalled();

    view.rerender(<BackupsAutoRefresh active intervalMs={5_000} />);
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender(<BackupsAutoRefresh active={false} intervalMs={5_000} />);
    vi.advanceTimersByTime(30_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("fetches nothing while the tab is hidden, and catches up when it is shown again", () => {
    render(<BackupsAutoRefresh active intervalMs={5_000} />);
    setVisibility("hidden");
    vi.advanceTimersByTime(20_000);
    expect(refresh).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("removes its timer and listener when the page is left", () => {
    const view = render(<BackupsAutoRefresh active intervalMs={5_000} />);
    view.unmount();
    vi.advanceTimersByTime(20_000);
    setVisibility("visible");
    expect(refresh).not.toHaveBeenCalled();
  });
});
