import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { useUserDirectory } from "../use-user-directory";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const refusal = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

describe("useUserDirectory", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
  });

  it("names each account by its display name and handle", async () => {
    vi.mocked(api.get).mockResolvedValue({ users: [{ id: "u1", username: "ops", displayName: "Ops Team" }, { id: "u2", username: "root" }] });
    const { result } = renderHook(() => useUserDirectory(true));
    expect(result.current.users).toBeNull();
    await waitFor(() => expect(result.current.users).toEqual([
      { id: "u1", label: "Ops Team (@ops)" },
      { id: "u2", label: "@root" },
    ]));
    expect(result.current.failed).toBe(false);
  });

  it("asks nothing while it is not needed", () => {
    renderHook(() => useUserDirectory(false));
    expect(api.get).not.toHaveBeenCalled();
  });

  it("leaves a viewer without user:read the plain input and offers no retry", async () => {
    vi.mocked(api.get).mockRejectedValue(refusal(403));
    const { result } = renderHook(() => useUserDirectory(true));
    await waitFor(() => expect(result.current.users).toEqual([]));
    expect(result.current.failed).toBe(false);
  });

  it("offers a retry when the directory could not be read for another reason", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(refusal(502)).mockResolvedValueOnce({ users: [{ id: "u1", username: "ops" }] });
    const { result } = renderHook(() => useUserDirectory(true));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.users).toEqual([]);

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.users).toEqual([{ id: "u1", label: "@ops" }]));
    expect(result.current.failed).toBe(false);
  });
});
