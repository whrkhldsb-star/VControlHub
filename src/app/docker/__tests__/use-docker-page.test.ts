import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for `useDockerPage`.
 *
 * Two properties carry real risk here.
 *
 * 1. **Destructive actions go through an in-app confirm.** `container remove`
 *    and `compose down` must stage a pending item rather than firing straight at
 *    the API — `down` in particular tears down a project's containers. Neither
 *    may touch the network until the user confirms.
 *
 * 2. **The server pin.** Every request carries `serverId` from the selection at
 *    the time the action started, and the post-action refresh is skipped when the
 *    user switched servers mid-flight. Without that guard, a stale closure aborts
 *    the new selection's in-flight list request and repaints server A's
 *    containers under server B's name — which, for a destructive follow-up, means
 *    acting on a list that does not belong to the selected host.
 */
const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), addToast: vi.fn(), t: (key: string) => key }));

vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: mocks.addToast }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: mocks.t }) }));

import { useDockerPage } from "../use-docker-page";

const container = { Id: "c1", Names: ["/web"], State: "running", Image: "nginx" } as never;

function listResponse(names: string[] = ["/web"]) {
  return {
    containers: names.map((n, i) => ({ Id: `c${i + 1}`, Names: [n], State: "running", Image: "nginx" })),
    projects: [],
  };
}

async function setup(servers: Array<{ id: string; name: string; host: string }> = [], canManageHubHost = true) {
  const hook = renderHook(() => useDockerPage(servers as never, canManageHubHost));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe("useDockerPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockReset().mockResolvedValue(listResponse());
    mocks.post.mockReset().mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", "/docker");
  });

  describe("destructive confirmation", () => {
    it("stages a container removal without calling the API", async () => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      act(() => { result.current.requestRemoval(container); });
      expect(result.current.pendingRemoval).toMatchObject({ Id: "c1" });
      expect(mocks.post).not.toHaveBeenCalled();
    });

    it("removes the container only after confirmation", async () => {
      const { result } = await setup();
      await act(async () => {});
      act(() => { result.current.requestRemoval(container); });
      mocks.post.mockClear();
      await act(async () => { await result.current.confirmRemoval(); });
      expect(mocks.post).toHaveBeenCalledWith("/api/docker/containers", { id: "c1", action: "remove" });
      expect(result.current.pendingRemoval).toBeNull();
    });

    it("keeps a removal retryable if the daemon refuses it", async () => {
      const { result } = await setup();
      let reject!: (error: Error) => void;
      mocks.post.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
      act(() => result.current.requestRemoval(container));
      let completion!: Promise<void>;
      act(() => { completion = result.current.confirmRemoval(); });
      expect(result.current.busyContainers.has("c1")).toBe(true);
      expect(result.current.pendingRemoval).toBe(container);
      await act(async () => { reject(new Error("refused")); await completion; });
      expect(result.current.pendingRemoval).toBe(container);
      expect(result.current.dialogError).toBe("refused");
      expect(result.current.busyContainers.size).toBe(0);
    });

    it("stages a compose down instead of tearing the project down immediately", async () => {
      // `down` stops and removes every container in the project.
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      await act(async () => { await result.current.handleProjectAction("stack", "down"); });
      expect(result.current.pendingProjectDown).toBe("stack");
      expect(mocks.post).not.toHaveBeenCalled();
    });

    it("shows compose output or engine status and discards it on target change", async () => {
      const { result } = await setup();
      mocks.post.mockResolvedValueOnce({ stdout: "web-1 running\n" });
      await act(async () => { await result.current.handleProjectAction("stack", "ps"); });
      expect(result.current.projectStatus).toEqual({ project: "stack", output: "web-1 running" });
      mocks.post.mockResolvedValueOnce({ stdout: '{"Name":"db-1"}', containers: [{ name: "db-1", image: "postgres", state: "exited", status: "Exited (1)" }] });
      await act(async () => { await result.current.handleProjectAction("stack", "ps"); });
      expect(result.current.projectStatus?.output).toContain("Exited (1)");
      act(() => result.current.setSelectedServerId("another"));
      expect(result.current.projectStatus).toBeNull();
    });

    it("[F2] says a project action is done, and that it went container by container where the server has no compose", async () => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockResolvedValueOnce({ ok: true, mode: "engine-fallback" });
      await act(async () => { await result.current.handleProjectAction("stack", "start"); });
      expect(mocks.addToast).toHaveBeenLastCalledWith("success", "dockerPage.project.doneByContainer");
      mocks.post.mockResolvedValueOnce({ ok: true, mode: "compose-cli" });
      await act(async () => { await result.current.handleProjectAction("stack", "start"); });
      expect(mocks.addToast).toHaveBeenLastCalledWith("success", "dockerPage.project.done.start");
    });

    it("runs start project actions without a confirm step", async () => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      await act(async () => { await result.current.handleProjectAction("stack", "start"); });
      expect(result.current.pendingProjectDown).toBeNull();
      expect(result.current.pendingDisruption).toBeNull();
      expect(mocks.post).toHaveBeenCalledWith("/api/docker/compose", { project: "stack", action: "start" });
    });

    it.each(["stop", "restart", "up"] as const)("stages a project %s for confirmation instead of running it on one click", async (action) => {
      // These interrupt every container of the project.
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      await act(async () => { await result.current.handleProjectAction("stack", action); });
      expect(result.current.pendingDisruption).toEqual({ kind: "project", project: "stack", action, typed: false });
      expect(mocks.post).not.toHaveBeenCalled();
      await act(async () => { await result.current.confirmDisruption(); });
      expect(mocks.post).toHaveBeenCalledWith("/api/docker/compose", { project: "stack", action });
      expect(result.current.pendingDisruption).toBeNull();
    });

    it.each(["stop", "restart"] as const)("stages a container %s for confirmation", async (action) => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      act(() => result.current.requestContainerAction(container, action));
      expect(result.current.pendingDisruption).toEqual({ kind: "container", container, action, typed: false });
      expect(mocks.post).not.toHaveBeenCalled();
      await act(async () => { await result.current.confirmDisruption(); });
      expect(mocks.post).toHaveBeenCalledWith("/api/docker/containers", { id: "c1", action });
      expect(result.current.pendingDisruption).toBeNull();
    });

    it("asks for the typed name and sends confirmSelfTarget for VControlHub's own containers", async () => {
      const own = { ...(container as object), VchControlPlane: "member" } as never;
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      act(() => result.current.requestContainerAction(own, "restart"));
      expect(result.current.pendingDisruption).toMatchObject({ kind: "container", action: "restart", typed: true });
      await act(async () => { await result.current.confirmDisruption(); });
      expect(mocks.post).toHaveBeenCalledWith("/api/docker/containers", { id: "c1", action: "restart", confirmSelfTarget: true });
      // Removing one goes through the same typed confirmation, not the plain removal dialog.
      act(() => result.current.requestRemoval(own));
      expect(result.current.pendingRemoval).toBeNull();
      expect(result.current.pendingDisruption).toMatchObject({ kind: "container", action: "remove", typed: true });
    });

    it("switches to the typed confirmation when the server reports a control-plane target", async () => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockRejectedValueOnce(Object.assign(new Error("needs confirmation"), {
        body: { details: { selfTarget: true, requiresConfirmation: true } },
      }));
      act(() => result.current.requestContainerAction(container, "stop"));
      await act(async () => { await result.current.confirmDisruption(); });
      expect(result.current.pendingDisruption).toMatchObject({ kind: "container", action: "stop", typed: true });
      expect(result.current.dialogError).toBe("needs confirmation");
    });

    it("tracks busy state per container", async () => {
      // One string for all containers re-enabled a container's buttons while its own request still ran.
      const second = { ...(container as object), Id: "c2", Names: ["/api"] } as never;
      const { result } = await setup();
      await act(async () => {});
      const pending: Array<(value: unknown) => void> = [];
      mocks.post.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
      let first!: Promise<void>, other!: Promise<void>;
      act(() => { first = result.current.handleAction(container, "start"); });
      act(() => { other = result.current.handleAction(second, "start"); });
      expect([...result.current.busyContainers].sort()).toEqual(["c1", "c2"]);
      await act(async () => { pending[0]!({ ok: true }); await first; });
      expect([...result.current.busyContainers]).toEqual(["c2"]);
      await act(async () => { pending[1]!({ ok: true }); await other; });
      expect(result.current.busyContainers.size).toBe(0);
    });

    it("issues no mutating request when confirming with nothing staged", async () => {
      const { result } = await setup();
      await act(async () => {});
      mocks.post.mockClear();
      await act(async () => {
        await result.current.confirmRemoval();
        await result.current.confirmProjectDown();
      });
      // A background list refresh may still run; what must not happen is a POST.
      expect(mocks.post).not.toHaveBeenCalled();
    });
  });

  describe("failures", () => {
    it("says why the logs could not be read", async () => {
      // "获取日志失败" alone, whatever the server answered.
      const { result } = await setup();
      mocks.get.mockRejectedValueOnce(new Error("容器 c1 不存在"));
      await act(async () => { await result.current.fetchLogs("c1"); });
      expect(result.current.logs).toBe("dockerPage.error.logs: 容器 c1 不存在");
    });

    it("stops loading when there is no target to ask", async () => {
      const { result } = await setup([], false);
      expect(result.current.error).toBe("dockerPage.error.noTargets");
      expect(mocks.get).not.toHaveBeenCalled();
    });
  });

  describe("server pin", serverPinTests);
});

function serverPinTests() {
  it("keeps the new host's stats when the previous host answers late for the same container id", async () => {
    const servers = [{ id: "srv_1", name: "web", host: "10.0.0.1" }];
    let finishOld!: (response: { data: { cpuPercent: number } }) => void;
    const oldStats = new Promise<{ data: { cpuPercent: number } }>((resolve) => { finishOld = resolve; });
    mocks.get.mockImplementation(async (url: string) => {
      if (!url.includes("stats=")) return { data: [container] };
      return url.includes("serverId=srv_1") ? { data: { cpuPercent: 25 } } : oldStats;
    });

    const { result } = await setup(servers, true);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/api/docker/containers?stats=c1", expect.anything()));
    act(() => result.current.setSelectedServerId("srv_1"));
    await waitFor(() => expect(result.current.stats.c1?.cpuPercent).toBe(25));
    await act(async () => { finishOld({ data: { cpuPercent: 80 } }); });
    expect(result.current.stats.c1?.cpuPercent).toBe(25);
    await act(async () => { result.current.setSelectedServerId(""); });
  });

  it("omits serverId for the hub host and includes it for a remote node", async () => {
    const servers = [{ id: "srv_1", name: "web", host: "10.0.0.1" }];
    const { result } = await setup(servers, true);
    await act(async () => {});
    mocks.post.mockClear();
    await act(async () => { await result.current.handleAction(container, "restart"); });
    // Hub host is the default for a platform manager: no serverId sent.
    expect(mocks.post.mock.calls[0]![1]).not.toHaveProperty("serverId");

    act(() => { result.current.setSelectedServerId("srv_1"); });
    await act(async () => {});
    mocks.post.mockClear();
    await act(async () => { await result.current.handleAction(container, "restart"); });
    expect(mocks.post.mock.calls[0]![1]).toMatchObject({ serverId: "srv_1" });
  });

  it("defaults a non-platform-manager to their first server rather than the hub host", async () => {
    // The hub host answers 403 for them (see assertHubHostDockerAccess), so
    // defaulting there would render an error on page load.
    const servers = [{ id: "srv_1", name: "web", host: "10.0.0.1" }];
    const { result } = await setup(servers, false);
    await act(async () => {});
    expect(result.current.selectedServerId).toBe("srv_1");
  });

  it("surfaces an ok:false payload as an error instead of reporting success", async () => {
    mocks.post.mockResolvedValue({ ok: false, message: "container is already stopped" });
    const { result } = await setup();
    await act(async () => {});
    await act(async () => { await result.current.handleAction(container, "stop"); });
    expect(mocks.addToast).toHaveBeenCalledWith("error", "container is already stopped");
  });

  it("reports a thrown request failure", async () => {
    mocks.post.mockRejectedValue(new Error("daemon unreachable"));
    const { result } = await setup();
    await act(async () => {});
    await act(async () => { await result.current.handleAction(container, "stop"); });
    expect(mocks.addToast).toHaveBeenCalledWith("error", "daemon unreachable");
    expect(result.current.busyContainers.size).toBe(0);
  });

  it("clears the action spinner even when the request fails", async () => {
    mocks.post.mockRejectedValue(new Error("boom"));
    const { result } = await setup();
    await act(async () => {});
    await act(async () => { await result.current.handleAction(container, "stop"); });
    expect(result.current.busyContainers.size).toBe(0);
  });
}
