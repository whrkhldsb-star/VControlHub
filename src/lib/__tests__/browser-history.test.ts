// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropHistoryEntry, replaceBrowserUrl, watchHistorySteps } from "../browser-history";

// In the order of the app: first the watch, then the router and the pages. (Browsers go by that order; jsdom calls
// capture listeners first whenever they were added, so it would pass either way.)
const added = vi.spyOn(window, "addEventListener");
watchHistorySteps();
watchHistorySteps();
const watches = added.mock.calls.filter(([type]) => type === "popstate").length;

const heard = vi.fn();
beforeEach(() => {
  // On top of the history: what an earlier test went back from still counts in its length.
  window.history.pushState(null, "", "/");
  window.addEventListener("popstate", heard);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  heard.mockReset();
  window.removeEventListener("popstate", heard);
  window.history.replaceState(null, "", "/");
});

it("drops Next's internal markers so the router adopts the new URL, keeping other state", () => {
  window.history.replaceState({ __NA: true, _N: 1, marker: "router" }, "", "/settings");
  const spy = vi.spyOn(window.history, "replaceState");
  replaceBrowserUrl("#team-workspaces");
  expect(spy).toHaveBeenCalledWith({ marker: "router" }, "", "#team-workspaces");
  expect(window.location.hash).toBe("#team-workspaces");
});

it("listens once, however often it is asked to", () => {
  expect(watches).toBe(1);
});

describe("taking the top entry off the history", () => {
  const dropped = () => new Promise<void>((resolve) => dropHistoryEntry("extra", resolve));

  it("leaves the address and the router's state as they are, and tells nobody", async () => {
    window.history.replaceState({ __NA: true, tree: "old" }, "", "/tickets?create=1");
    const length = window.history.length;
    window.history.pushState({ __NA: true, tree: "new", extra: true }, "", "/tickets?create=1&q=a");
    await dropped();
    expect(window.location.search).toBe("?create=1&q=a");
    expect(window.history.state).toEqual({ __NA: true, tree: "new" });
    expect(heard).not.toHaveBeenCalled();
    // The entry below is the current one: a new entry takes the place of the dropped one.
    window.history.pushState(null, "", "/next");
    expect(window.history.length).toBe(length + 1);
  });

  it("carries over an address written while the step is on its way", async () => {
    window.history.replaceState({}, "", "/tickets?create=1");
    window.history.pushState({ extra: true }, "", "/tickets?create=1");
    const step = dropped();
    replaceBrowserUrl("/tickets");
    await step;
    expect(window.location.pathname + window.location.search).toBe("/tickets");
    expect(window.history.state).toEqual({});
  });

  it("leaves a navigation that came first to the router", async () => {
    window.history.replaceState({}, "", "/tickets");
    window.history.pushState({ extra: true }, "", "/tickets");
    vi.spyOn(window.history, "back").mockImplementation(() => {
      window.history.replaceState({ page: "servers" }, "", "/servers");
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    });
    await dropped();
    expect(window.location.pathname).toBe("/servers");
    expect(window.history.state).toEqual({ page: "servers" });
    expect(heard).toHaveBeenCalledOnce();
  });

  it("does not swallow a later Back when the browser never answers the step", () => {
    vi.useFakeTimers();
    window.history.replaceState({ extra: true }, "", "/tickets");
    vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    const settled = vi.fn();
    dropHistoryEntry("extra", settled);
    vi.advanceTimersByTime(2_000);
    expect(settled).toHaveBeenCalledOnce();
    window.history.replaceState(null, "", "/tickets");
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(heard).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  });
});
