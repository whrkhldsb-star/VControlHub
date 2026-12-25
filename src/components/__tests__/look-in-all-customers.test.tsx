import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { LookInAllCustomers } from "../look-in-all-customers";

vi.mock("@/lib/http/api-client", async (original) => ({ ...await original<typeof import("@/lib/http/api-client")>(), api: { post: vi.fn() } }));
const reload = vi.fn();
const open = (roles: Parameters<typeof gateFromRoles>[0], team: string | null) =>
  renderWithI18n(<SessionGateProvider value={gateFromRoles(roles, undefined, team)}><LookInAllCustomers /></SessionGateProvider>, { locale: "zh" });

beforeEach(() => { vi.resetAllMocks(); vi.stubGlobal("location", { ...window.location, reload }); });
afterEach(() => vi.unstubAllGlobals());

it("lets an administrator who has one customer selected open the same address among all customers", async () => {
  vi.mocked(api.post).mockResolvedValue({ success: true });
  open(["admin"], "team-a");
  fireEvent.click(screen.getByRole("button", { name: "在全部客户里打开" }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(api.post).toHaveBeenCalledWith("/api/teams/switch", { teamId: null });
});

it("says why when the switch is refused, and stays", async () => {
  vi.mocked(api.post).mockRejectedValue(new Error("会话已过期"));
  open(["admin"], "team-a");
  fireEvent.click(screen.getByRole("button", { name: "在全部客户里打开" }));
  expect(await screen.findByText("会话已过期")).toBeInTheDocument();
  expect(reload).not.toHaveBeenCalled();
});

it("is not there for a customer's account, nor for an administrator who sees all customers already", () => {
  for (const [roles, team] of [[["operator"], "team-a"], [["admin"], null]] as const) {
    const view = open([...roles], team);
    expect(screen.queryByRole("button")).toBeNull();
    expect(view.container).toHaveTextContent("");
    view.unmount();
  }
});
