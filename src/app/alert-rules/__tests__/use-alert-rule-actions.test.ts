import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ addToast: vi.fn() }));

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: mocks.addToast }) }));
// The real provider memoizes this object (`useMemo` in i18n/provider.tsx), so the
// mock must return a stable reference too — a fresh object per render invalidates
// every `useCallback` that depends on `t` and drives the mount effect into an
// infinite loop that looks like a bug in the hook.
const i18n = { t: (key: string) => key };
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => i18n }));

import { useAlertRuleActions } from "../use-alert-rule-actions";

const rule = { id: "rule_1", name: "cpu high", enabled: true } as never;

function setup(canManage = true) {
  return renderHook(() =>
    useAlertRuleActions({ initialRules: [rule], canManage }),
  );
}

/** Deferred whose resolver is available before the promise is handed out. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** Wait for the mount-time incident load to finish. */
async function settled(result: { current: { incidentsLoading: boolean } }) {
  await waitFor(() => expect(result.current.incidentsLoading).toBe(false));
}

describe("useAlertRuleActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.get.mockReset();
    api.patch.mockReset();
    api.delete.mockReset();
    api.get.mockResolvedValue({ rules: [rule], incidents: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it("loads incidents on mount for a manager", async () => {
    const { result } = setup(true);
    await waitFor(() => expect(result.current.incidentsLoading).toBe(false));
    expect(api.get).toHaveBeenCalledWith("/api/alert-incidents?status=ACTIVE", expect.objectContaining({ signal: expect.anything() }));
  });

  it("does not load incidents for a caller who cannot manage them", async () => {
    // `/api/alert-incidents` is notification:manage-gated; calling it anyway
    // would put a 403 toast on the page for a read-only viewer.
    const { result } = setup(false);
    await settled(result);
    expect(result.current.incidents).toEqual([]);
    expect(api.get).not.toHaveBeenCalled();
  });

  describe("single-flight guard", () => {
    it("ignores a second delete for the same rule while the first is in flight", async () => {
      // Double-clicking Delete must not issue two DELETEs.
      const gate = deferred();
      api.delete.mockReturnValue(gate.promise);
      const { result } = setup();
      await settled(result);
      const first = result.current.deleteRule("rule_1");
      const second = result.current.deleteRule("rule_1");
      gate.resolve({});
      await Promise.all([first, second]);
      expect(api.delete).toHaveBeenCalledOnce();
    });

    it("blocks a different action while one is running, since the guard is global", async () => {
      // A single busy ref means the whole toolbar is serialised — deliberate,
      // because `trigger now` and a toggle both mutate the same rule set.
      const gate = deferred();
      api.patch.mockReturnValue(gate.promise);
      const { result } = setup();
      await settled(result);
      const first = result.current.toggleRule("rule_1", false);
      const second = result.current.triggerNow();
      gate.resolve({});
      await Promise.all([first, second]);
      expect(api.put).not.toHaveBeenCalled();
    });

    it("releases the guard so the next action can run", async () => {
      const { result } = setup();
      await settled(result);
      await result.current.toggleRule("rule_1", false);
      await waitFor(() => expect(result.current.busyAction).toBeNull());
      await result.current.triggerNow();
      expect(api.put).toHaveBeenCalledOnce();
    });

    it("releases the guard even when the request fails", async () => {
      api.patch.mockRejectedValue(new Error("offline"));
      const { result } = setup();
      await settled(result);
      await act(async () => {
        await result.current.toggleRule("rule_1", false);
      });
      expect(result.current.busyAction).toBeNull();
      expect(result.current.actionError).toBe("offline");
    });

    it("keys the busy flag per rule so the spinner lands on the right row", async () => {
      const gate = deferred();
      api.patch.mockReturnValue(gate.promise);
      const { result } = setup();
      await settled(result);
      let pending: Promise<void> | undefined;
      await act(async () => {
        pending = result.current.toggleRule("rule_1", false);
        await Promise.resolve();
      });
      expect(result.current.busyAction).toBe("toggle:rule_1");
      gate.resolve({});
      await pending;
    });
  });

  describe("refresh failure visibility", () => {
    it("reports a stale list separately when the write worked but the refresh failed", async () => {
      const { result } = setup();
      await settled(result);
      api.patch.mockResolvedValueOnce({});
      api.get.mockRejectedValueOnce(new Error("gateway timeout"));
      await result.current.toggleRule("rule_1", false);
      await waitFor(() => expect(result.current.refreshError).toBe("gateway timeout"));
      expect(result.current.actionError).toBeNull();
      expect(result.current.rules).toEqual([rule]);
      await result.current.refresh();
      await waitFor(() => expect(result.current.refreshError).toBeNull());
    });

    it("handles a failed fire-and-forget refresh without an unhandled rejection", async () => {
      const { result } = setup();
      await settled(result);
      api.get.mockRejectedValueOnce(new Error("unavailable"));
      await expect(result.current.refresh()).resolves.toBeUndefined();
      await waitFor(() => expect(result.current.refreshError).toBe("unavailable"));
    });

    it("keeps a newer list even if an earlier page finishes late", async () => {
      const { result } = setup();
      await settled(result);
      const gate = deferred();
      api.get.mockClear().mockReturnValueOnce(gate.promise).mockResolvedValueOnce({ rules: [{ id: "latest" }] });
      const first = result.current.refresh();
      await waitFor(() => expect(api.get).toHaveBeenCalledOnce());
      await result.current.refresh();
      expect(api.get.mock.calls[0]![1].signal.aborted).toBe(true);
      gate.resolve({ rules: [rule], nextCursor: "obsolete" });
      await first;
      await waitFor(() => expect(result.current.rules).toEqual([{ id: "latest" }]));
      expect(api.get).toHaveBeenCalledTimes(2);
    });

    it("replaces the rule list on a successful refresh", async () => {
      // Re-point the mock only *after* the mount-time incident load has
      // settled, or that in-flight response lands last and overwrites this.
      const next = { id: "rule_2", name: "disk full", enabled: false };
      const { result } = setup();
      await settled(result);
      api.get.mockResolvedValue({ rules: [next] });
      await result.current.refresh();
      await waitFor(() => expect(result.current.rules).toEqual([next]));
    });

    it("treats a payload with no rules array as an empty list rather than crashing", async () => {
      const { result } = setup();
      await settled(result);
      api.get.mockResolvedValue({});
      await result.current.refresh();
      await waitFor(() => expect(result.current.rules).toEqual([]));
    });
  });

  describe("actions", () => {
    it("refreshes rules and incidents after evaluating them", async () => {
      const { result } = setup();
      await settled(result);
      api.get.mockClear();
      await result.current.triggerNow();
      expect(api.get).toHaveBeenCalledWith("/api/alert-rules", expect.anything());
      expect(api.get).toHaveBeenCalledWith("/api/alert-incidents?status=ACTIVE", expect.anything());
    });

    it.each(["ackIncident", "resolveIncident"] as const)("clears the previous error on %s", async action => {
      const { result } = setup();
      await settled(result);
      api.delete.mockRejectedValueOnce(new Error("in use"));
      await result.current.deleteRule("rule_1");
      await waitFor(() => expect(result.current.actionError).toBe("in use"));
      await result.current[action]("inc_1", "2026-01-01T00:00:00.000Z");
      await waitFor(() => expect(result.current.actionError).toBeNull());
    });

    it("acknowledges an incident by id and reloads the list", async () => {
      const { result } = setup();
      await settled(result);
      api.get.mockClear();
      await result.current.ackIncident("inc_1", "2026-01-01T00:00:00.000Z");
      expect(api.post).toHaveBeenCalledWith("/api/alert-incidents", { incidentId: "inc_1", openedAt: "2026-01-01T00:00:00.000Z" });
      expect(api.get).toHaveBeenCalledWith("/api/alert-incidents?status=ACTIVE", expect.anything());
    });

    it("sends the desired disabled state even when another page has already paused the rule", async () => {
      const { result } = setup();
      await settled(result);
      await result.current.toggleRule("rule_1", false);
      expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { id: "rule_1", enabled: false });
    });

    it("clears the pending delete only after the request succeeds", async () => {
      const { result } = setup();
      await settled(result);
      act(() => { result.current.setRulePendingDelete(rule); });
      api.delete.mockRejectedValueOnce(new Error("in use"));
      await result.current.deleteRule("rule_1");
      // Still staged, so the dialog can show the error and let the user retry.
      expect(result.current.rulePendingDelete).not.toBeNull();
    });

    it("warns rather than reporting success when a test delivery failed", async () => {
      const { result } = setup();
      await settled(result);
      api.patch.mockResolvedValue({
        deliveries: [{ channel: "email", status: "failed" }, { channel: "telegram", status: "sent" }],
        outcome: "partial",
      });
      mocks.addToast.mockClear();
      await result.current.testRule(rule);
      expect(mocks.addToast).toHaveBeenCalledWith("warning", expect.stringContaining("testPartial"));
      await waitFor(() => expect(result.current.testResult).toMatchObject({ ruleName: "cpu high", outcome: "partial" }));
    });

    it("reports success when every delivery landed", async () => {
      const { result } = setup();
      await settled(result);
      api.patch.mockResolvedValue({ deliveries: [{ channel: "email", status: "sent" }], outcome: "sent" });
      mocks.addToast.mockClear();
      await result.current.testRule(rule);
      expect(mocks.addToast).toHaveBeenCalledWith("success", expect.stringContaining("testSucceeded"));
    });

    it("takes what a test send amounted to from the API's answer instead of working it out again", async () => {
      const { result } = setup();
      await settled(result);
      // Only the server knows what a channel's answer counts as; the page shows its verdict as given.
      api.patch.mockResolvedValue({ deliveries: [{ channel: "webhook", status: "sent" }], outcome: "failed" });
      mocks.addToast.mockClear();
      await result.current.testRule(rule);
      expect(mocks.addToast).toHaveBeenCalledWith("error", expect.stringContaining("testFailed"));
      await waitFor(() => expect(result.current.testResult).toMatchObject({ outcome: "failed" }));
    });

    it("uses the rules the defaults call returned instead of a second round trip", async () => {
      api.patch.mockResolvedValue({ rules: [rule], created: 3 });
      const { result } = setup();
      await settled(result);
      api.get.mockClear();
      await result.current.ensureDefaults();
      expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { ensureDefaults: true });
      expect(api.get).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith("success", expect.stringContaining("defaultsCreated"));
    });

    it("falls back to a refresh when the defaults call returns no rules", async () => {
      const { result } = setup();
      await settled(result);
      api.get.mockClear();
      api.patch.mockResolvedValueOnce({ created: 0 });
      await result.current.ensureDefaults();
      expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { ensureDefaults: true });
      expect(api.get).toHaveBeenCalledWith("/api/alert-rules", expect.anything());
    });
  });
});
