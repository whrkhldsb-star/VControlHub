/**
 * The active customer is one cookie per browser, while each tab keeps showing the customer it was
 * rendered for. A switch is announced to the other tabs, and a tab that shows another customer is blocked
 * until it reloads.
 */
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionGateProvider } from "@/lib/auth/session-context";
import type { SessionGate } from "@/lib/auth/session-gate";
import { api } from "@/lib/http/api-client";
import { resetActiveWorkRegistryForTests } from "@/lib/forms/active-work-guard";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import {
  announceCustomerScope,
  CUSTOMER_SCOPE_CHANNEL,
  CUSTOMER_SCOPE_STORAGE_KEY,
  isCustomerScopeStale,
  parseCustomerScopeMessage,
  type CustomerScopeMessage,
} from "@/lib/hooks/customer-scope";
import { CustomerScopeGuard } from "../customer-scope-guard";
import { CustomerSwitcher } from "../customer-switcher";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../toast-provider", () => ({
  useToast: () => ({ addToast: vi.fn() }),
  ToastProvider: ({ children }: { children: ReactNode }) => children,
}));

/** Every channel of the page, so a test can deliver a message "from another tab". */
class FakeChannel {
  static open: FakeChannel[] = [];
  static posted: unknown[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { FakeChannel.open.push(this); }
  postMessage(data: unknown) { FakeChannel.posted.push(data); }
  close() { FakeChannel.open = FakeChannel.open.filter((channel) => channel !== this); }
  static deliver(data: unknown) { for (const channel of FakeChannel.open) channel.onmessage?.({ data }); }
}

const fromOtherTab = (overrides: Partial<CustomerScopeMessage> = {}): CustomerScopeMessage =>
  ({ tabId: "another-tab", userId: "u1", teamId: "team_b", name: "Beta", at: Date.now() + 1_000, ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
  FakeChannel.open = [];
  FakeChannel.posted = [];
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  window.localStorage.clear();
  document.documentElement.dataset.preferencesUser = "u1";
  resetActiveWorkRegistryForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetActiveWorkRegistryForTests();
});

describe("customer scope messages", () => {
  it("accepts well-formed messages only", () => {
    const message = fromOtherTab();
    expect(parseCustomerScopeMessage(message)).toEqual(message);
    expect(parseCustomerScopeMessage(JSON.stringify(message))).toEqual(message);
    expect(parseCustomerScopeMessage({ ...message, teamId: null, name: 5 })).toMatchObject({ teamId: null, name: null });
    for (const bad of [null, "not json", 7, {}, { ...message, teamId: 3 }, { ...message, at: "now" }, { ...message, tabId: undefined }]) {
      expect(parseCustomerScopeMessage(bad)).toBeNull();
    }
  });

  it("is stale only for the same account showing another customer", () => {
    expect(isCustomerScopeStale(fromOtherTab(), "u1", "team_a")).toBe(true);
    expect(isCustomerScopeStale(fromOtherTab({ teamId: null }), "u1", "team_a")).toBe(true);
    expect(isCustomerScopeStale(fromOtherTab(), "u1", "team_b")).toBe(false);
    expect(isCustomerScopeStale(fromOtherTab(), "someone-else", "team_a")).toBe(false);
    expect(isCustomerScopeStale(null, "u1", "team_a")).toBe(false);
  });
});

describe("CustomerScopeGuard", () => {
  it("blocks the tab when another tab switches the customer, and offers only a reload", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    act(() => FakeChannel.deliver(fromOtherTab()));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Customer switched in another tab");
    expect(dialog).toHaveTextContent("“Beta”");
    // Not dismissible: Escape leaves it in place.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(reload).toHaveBeenCalledOnce();
    // A beforeunload prompt can leave this same page mounted when the user chooses to stay.
    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("also hears the switch through localStorage where BroadcastChannel is missing", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: CUSTOMER_SCOPE_STORAGE_KEY, newValue: JSON.stringify(fromOtherTab({ teamId: null, name: null })) }));
    });
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("“All customers”");
  });

  it("blocks a tab that was still loading when another tab switched the customer", async () => {
    // Rendered for team A by the server; the switch was announced before the page's scripts ran.
    vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(Date.now() - 5_000);
    window.localStorage.setItem(CUSTOMER_SCOPE_STORAGE_KEY, JSON.stringify(fromOtherTab({ at: Date.now() - 2_000 })));
    render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    expect(await screen.findByTestId("customer-scope-stale")).toHaveTextContent("Beta");
  });

  it("takes a switch from before the page was asked for as part of what it shows", () => {
    vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(Date.now() - 5_000);
    window.localStorage.setItem(CUSTOMER_SCOPE_STORAGE_KEY, JSON.stringify(fromOtherTab({ at: Date.now() - 60_000 })));
    render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    expect(screen.queryByTestId("customer-scope-stale")).toBeNull();
  });

  it("ignores another account, the same customer and its own announcements", () => {
    render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    act(() => FakeChannel.deliver(fromOtherTab({ userId: "u2" })));
    act(() => FakeChannel.deliver(fromOtherTab({ teamId: "team_a" })));
    act(() => FakeChannel.deliver({ garbage: true }));
    // A switch made in this very tab is announced to the others, never to itself.
    act(() => announceCustomerScope("team_b", "Beta"));
    expect(FakeChannel.posted).toHaveLength(1);
    act(() => FakeChannel.deliver(FakeChannel.posted[0]));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("lifts the block once the tab is rendered for the announced customer", async () => {
    const view = render(<CustomerScopeGuard userId="u1" teamId="team_a" />, { locale: "en" });
    act(() => FakeChannel.deliver(fromOtherTab()));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    view.rerender(<CustomerScopeGuard userId="u1" teamId="team_b" />);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

describe("CustomerSwitcher announces a switch", () => {
  it("tells the other tabs which customer is active now, by channel and by storage", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ teams: [{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Beta" }], currentTeamId: "team_a" });
    const gate: SessionGate = { roles: [], permissions: ["team:read", "team:manage"], authenticated: true, currentTeamId: "team_a" };
    render(<SessionGateProvider value={gate}><CustomerSwitcher /></SessionGateProvider>);
    expect(await screen.findByRole("option", { name: "Beta" })).toBeInTheDocument();
    expect(FakeChannel.posted).toHaveLength(0);

    vi.mocked(api.post).mockResolvedValueOnce({});
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "team_b" } });
    await waitFor(() => expect(FakeChannel.posted).toHaveLength(1));
    expect(FakeChannel.posted[0]).toMatchObject({ userId: "u1", teamId: "team_b", name: "Beta" });
    expect(FakeChannel.open.some((channel) => channel.name !== CUSTOMER_SCOPE_CHANNEL)).toBe(false);
    expect(parseCustomerScopeMessage(window.localStorage.getItem(CUSTOMER_SCOPE_STORAGE_KEY))).toMatchObject({ teamId: "team_b", name: "Beta" });
  });

  it("announces nothing when the switch is refused", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ teams: [{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Beta" }], currentTeamId: "team_a" });
    const gate: SessionGate = { roles: [], permissions: ["team:read", "team:manage"], authenticated: true, currentTeamId: "team_a" };
    render(<SessionGateProvider value={gate}><CustomerSwitcher /></SessionGateProvider>);
    await screen.findByRole("option", { name: "Beta" });
    vi.mocked(api.post).mockRejectedValueOnce(new Error("refused"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "team_b" } });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/teams/switch", { teamId: "team_b" }));
    expect(FakeChannel.posted).toHaveLength(0);
    expect(window.localStorage.getItem(CUSTOMER_SCOPE_STORAGE_KEY)).toBeNull();
  });
});
