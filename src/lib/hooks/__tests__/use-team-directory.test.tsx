import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { notifyCustomersChanged } from "@/lib/team/customers-changed";
import { recordActiveTeam, useTeamDirectory } from "../use-team-directory";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const acme = { id: "a", name: "Acme" };
const beta = { id: "b", name: "Beta" };

/** The shell's readers: the top bar and the switcher in the drawer and in the rail. */
function renderShellReaders(enabled = true) {
  return renderHook(() => [useTeamDirectory(enabled), useTeamDirectory(enabled), useTeamDirectory(enabled)] as const);
}

describe("useTeamDirectory", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
  });

  it("asks the server once for every reader of the shell", async () => {
    vi.mocked(api.get).mockResolvedValue({ teams: [acme], currentTeamId: "a" });
    const { result } = renderShellReaders();

    await waitFor(() => expect(result.current[0].data).toEqual({ teams: [acme], currentTeamId: "a" }));
    expect(result.current[1].data).toBe(result.current[0].data);
    expect(result.current[2].data).toBe(result.current[0].data);
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.get).toHaveBeenCalledWith("/api/teams?view=directory", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("publishes a confirmed customer change to every reader and ignores a stale response without fetching again", async () => {
    const pending = Promise.withResolvers<{ teams: typeof acme[]; currentTeamId: string }>();
    vi.mocked(api.get).mockResolvedValueOnce({ teams: [acme], currentTeamId: "a" }).mockReturnValueOnce(pending.promise);
    const { result } = renderShellReaders();
    await waitFor(() => expect(result.current[0].data?.teams).toEqual([acme]));
    act(() => notifyCustomersChanged());
    act(() => notifyCustomersChanged({ id: "a", name: "New name" }));
    act(() => notifyCustomersChanged(beta));
    await act(async () => pending.resolve({ teams: [acme], currentTeamId: "a" }));
    for (const reader of result.current) {
      expect(reader.data).toEqual({ teams: [{ id: "a", name: "New name" }, beta], currentTeamId: "a" });
    }
    act(() => notifyCustomersChanged({ id: "a", name: null }));
    expect(result.current[0].data).toEqual({ teams: [beta], currentTeamId: null });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("reads nothing without the permission", () => {
    const { result } = renderShellReaders(false);
    expect(result.current[0]).toEqual({ data: null, error: null });
    expect(api.get).not.toHaveBeenCalled();
  });

  it("shows a switch to every reader at once and drops a read that started before it", async () => {
    const older = Promise.withResolvers<{ teams: typeof acme[]; currentTeamId: string }>();
    vi.mocked(api.get).mockResolvedValueOnce({ teams: [acme, beta], currentTeamId: "a" }).mockReturnValueOnce(older.promise);
    const { result } = renderShellReaders();
    await waitFor(() => expect(result.current[0].data?.currentTeamId).toBe("a"));

    act(() => notifyCustomersChanged());
    act(() => recordActiveTeam("b"));
    expect(result.current.map((reader) => reader.data?.currentTeamId)).toEqual(["b", "b", "b"]);

    await act(async () => older.resolve({ teams: [acme, beta], currentTeamId: "a" }));
    expect(result.current[0].data?.currentTeamId).toBe("b");
  });

  it("keeps the last confirmed list when a refresh fails, and reads again when customers change", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce({ teams: [acme], currentTeamId: null })
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce({ teams: [acme, beta], currentTeamId: null });
    const { result } = renderShellReaders();
    await waitFor(() => expect(result.current[0].data?.teams).toEqual([acme]));

    act(() => notifyCustomersChanged());
    await waitFor(() => expect(result.current[0].error).toBeInstanceOf(Error));
    expect(result.current[0].data?.teams).toEqual([acme]);

    act(() => notifyCustomersChanged());
    await waitFor(() => expect(result.current[0].data?.teams).toEqual([acme, beta]));
    expect(result.current[0].error).toBeNull();
  });

  it("forgets the directory once the last reader is gone", async () => {
    vi.mocked(api.get).mockResolvedValue({ teams: [acme], currentTeamId: "a" });
    const first = renderShellReaders();
    await waitFor(() => expect(first.result.current[0].data).not.toBeNull());
    first.unmount();

    const second = renderShellReaders();
    expect(second.result.current[0].data).toBeNull();
    await waitFor(() => expect(second.result.current[0].data).not.toBeNull());
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});
