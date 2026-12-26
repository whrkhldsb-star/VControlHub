import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useImageBedList } from "../use-image-bed-list";

const getMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { get: getMock } }));

const image = { id: "img_1", filename: "cat.png", mimeType: "image/png", sizeBytes: 1234, album: null, isPublic: true, createdAt: "2026-06-14T00:00:00Z", publicUrl: "/api/images/img_1/file" };
const listing = (overrides: Record<string, unknown> = {}) => ({ images: [image], total: 1, page: 1, ...overrides });
const asked = (call: number) => new URL(String(getMock.mock.calls[call]![0]), "http://localhost").searchParams;

describe("useImageBedList", () => {
  beforeEach(() => {
    getMock.mockReset();
    getMock.mockResolvedValue(listing());
    window.history.replaceState({}, "", "/image-bed");
  });
  afterEach(() => vi.useRealTimers());

  it("asks for the first page with no filter", async () => {
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(result.current.images).toEqual([image]));
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(asked(0))).toEqual({ page: "1", limit: "30" });
  });

  // The search came from the address but the first request went without it: the unfiltered first page showed,
  // and the filtered one replaced it 300 ms later.
  it("asks with the address's search from the first request on", async () => {
    window.history.replaceState({}, "", "/image-bed?q=cat");
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(result.current.images).toEqual([image]));
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(asked(0).get("q")).toBe("cat");
  });

  it("asks again once the typing pauses, from the first page", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    getMock.mockResolvedValue(listing({ total: 90, page: 2 }));
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    act(() => result.current.showPage(2));
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
    act(() => result.current.setSearch("ca"));
    act(() => result.current.setSearch("cat"));
    expect(getMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(3));
    expect(Object.fromEntries(asked(2))).toEqual({ page: "1", limit: "30", q: "cat" });
  });

  it("asks at once for the text just typed when the search is pressed, not for the one before it", async () => {
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(result.current.images).toEqual([image]));
    vi.useFakeTimers();
    act(() => result.current.setSearch("cat"));
    act(() => result.current.showPage(1));
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(asked(1).get("q")).toBe("cat");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
  });

  it("asks for everyone's images when told to", async () => {
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    act(() => result.current.setShowAll(true));
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
    expect(asked(1).get("all")).toBe("true");
    expect(result.current.showAll).toBe(true);
  });

  it("starts at page one when returning to a previously paged scope", async () => {
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(result.current.loading).toBe(false));
    getMock.mockResolvedValueOnce(listing({ total: 90, page: 3 }));
    act(() => result.current.showPage(3));
    await waitFor(() => expect(result.current.page).toBe(3));
    act(() => result.current.setShowAll(true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.setShowAll(false));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(asked(3).get("page")).toBe("1");
  });

  it("keeps the reason a read was refused with, and reads the page on screen again on request", async () => {
    getMock.mockRejectedValueOnce(new Error("缺少权限: image:read"));
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(result.current.error).toBe("缺少权限: image:read"));
    act(() => result.current.showPage());
    await waitFor(() => expect(result.current.images).toEqual([image]));
    expect(result.current.error).toBeNull();
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("shows the page the server answered with when the one asked for was emptied", async () => {
    const { result } = renderHook(() => useImageBedList());
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    getMock.mockResolvedValue(listing({ total: 30, page: 1 }));
    act(() => result.current.showPage(2));
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
    expect(asked(1).get("page")).toBe("2");
    await waitFor(() => expect(result.current.page).toBe(1));
  });
});
