import { act, renderHook } from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionGateProvider } from "@/lib/auth/session-context";
import type { SessionGate } from "@/lib/auth/session-gate";
import { CUSTOMER_SCOPE_STORAGE_KEY } from "@/lib/hooks/customer-scope";

const addToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast }) }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const postMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { post: postMock } }));

const { useNotificationLink } = await import("../use-notification-link");

function render(gate: Partial<SessionGate>) {
  const value: SessionGate = { roles: [], permissions: [], authenticated: true, currentTeamId: null, ...gate };
  const wrapper = ({ children }: { children: ReactNode }) => <SessionGateProvider value={value}>{children}</SessionGateProvider>;
  return renderHook(() => useNotificationLink(), { wrapper }).result.current;
}

async function click(handler: (event: MouseEvent<HTMLAnchorElement>) => void) {
  const event = { preventDefault: vi.fn() } as unknown as MouseEvent<HTMLAnchorElement>;
  await act(async () => { handler(event); });
  return event;
}

describe("useNotificationLink", () => {
  const assign = vi.fn();
  beforeEach(() => {
    postMock.mockResolvedValue({ success: true });
    vi.stubGlobal("location", { ...window.location, assign });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("switches an administrator to the notification's customer before opening it", async () => {
    const link = render({ roles: ["admin"], currentTeamId: "team_a" });
    expect(link.showCustomer).toBe(true);
    const event = await click(link.onOpen({ teamId: "team_b", teamName: "Beta", actionUrl: "/servers" }));
    expect(event.preventDefault).toHaveBeenCalled();
    // The other tabs still show the old customer: they have to hear of it.
    expect(JSON.parse(window.localStorage.getItem(CUSTOMER_SCOPE_STORAGE_KEY)!)).toMatchObject({ teamId: "team_b", name: "Beta" });
    expect(postMock).toHaveBeenCalledWith("/api/teams/switch", { teamId: "team_b" });
    expect(assign).toHaveBeenCalledWith("/servers");
  });

  it("keeps the current page and displays the API reason after a refused switch", async () => {
    postMock.mockRejectedValueOnce(new Error("Customer was removed"));
    const link = render({ roles: ["admin"], currentTeamId: "team_a" });
    await click(link.onOpen({ teamId: "team_b", actionUrl: "/requests" }));
    expect(addToast).toHaveBeenCalledWith("error", "Customer was removed");
    expect(assign).not.toHaveBeenCalled();
  });

  it("opens links directly when the target is already visible", async () => {
    for (const gate of [
      { roles: ["admin"] as SessionGate["roles"], currentTeamId: null },
      { roles: ["admin"] as SessionGate["roles"], currentTeamId: "team_b" },
      { roles: [] as SessionGate["roles"], currentTeamId: "team_a" },
    ]) {
      const event = await click(render(gate).onOpen({ teamId: "team_b", actionUrl: "/servers" }));
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(postMock).not.toHaveBeenCalled();
  });
});
