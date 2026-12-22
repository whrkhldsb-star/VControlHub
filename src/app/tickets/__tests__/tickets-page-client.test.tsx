import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", async (load) => ({ ...(await load<typeof import("next/navigation")>()), useRouter: () => router }));
vi.mock("@/components/customer-switcher", () => ({
  CustomerSwitcher: () => <select aria-label="customer" />,
}));
vi.mock("../ticket-workspace", () => ({
  TicketWorkspace: ({ onCreate }: { onCreate?: () => void }) => (
    <div data-testid="workspace">{onCreate ? <button type="button" onClick={onCreate}>empty list: new ticket</button> : null}</div>
  ),
}));
vi.mock("../create-ticket-form", () => ({
  CreateTicketForm: ({ onCreated, onClose }: { onCreated: () => void; onClose: () => void }) => (
    <>
      <button type="button" onClick={onClose}>
        ticket fields
      </button>
      <button type="button" onClick={onCreated}>
        ticket filed
      </button>
    </>
  ),
}));

import { TicketsPageClient } from "../tickets-page-client";

function renderPage(canCreate: boolean) {
  render(
    <TicketsPageClient
      header={{ title: "工单与请求", description: "提交资源、支持和运维请求" }}
      canCreate={canCreate}
      servers={[]}
      stats={<div>figures</div>}
      workspace={{ initialPage: null, initialBoard: null, canManage: false, now: new Date(0).toISOString() }}
    />,
  );
}

describe("TicketsPageClient", () => {
  beforeEach(() => window.history.replaceState({}, "", "/tickets"));

  it("asks for a customer before showing fields, then opens the form after switching", async () => {
    const user = userEvent.setup();
    const page = (allCustomers: boolean) => (
      <TicketsPageClient header={{ title: "工单与请求" }} canCreate servers={[]} stats={null}
        workspace={{ initialPage: null, initialBoard: null, canManage: true, allCustomers, now: new Date(0).toISOString() }} />
    );
    const view = render(page(true));
    await user.click(screen.getByText("empty list: new ticket"));
    expect(screen.getByRole("combobox", { name: "customer" })).toBeVisible();
    expect(screen.queryByText("ticket fields")).not.toBeInTheDocument();
    view.unmount();
    render(page(false));
    expect(screen.getByText("ticket fields")).toBeVisible();
    await user.click(screen.getByText("ticket fields"));
    expect(window.location.search).toBe("");
  });

  it("opens the new-ticket form from the header instead of showing it above the list", async () => {
    const user = userEvent.setup();
    renderPage(true);
    expect(screen.queryByText("ticket fields")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "新建工单" }));
    expect(screen.getByRole("heading", { name: "新建工单" })).toBeInTheDocument();
    expect(screen.getByText("ticket fields")).toBeInTheDocument();
    // While the form is open neither the header nor the empty list offers it again.
    expect(screen.queryByRole("button", { name: "新建工单" })).not.toBeInTheDocument();
    expect(screen.queryByText("empty list: new ticket")).not.toBeInTheDocument();

    await user.click(screen.getByText("ticket fields"));
    expect(screen.queryByText("ticket fields")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建工单" })).toBeInTheDocument();
  });

  it("closes the form for a filed ticket, then renders the page again for the address it keeps", async () => {
    // Asked for while the address still said create=1, the page was loaded anew with an empty form, or kept its old list.
    const addresses: string[] = [];
    router.refresh.mockImplementation(() => addresses.push(window.location.search));
    const user = userEvent.setup();
    renderPage(true);
    await user.click(screen.getByRole("button", { name: "新建工单" }));
    expect(window.location.search).toBe("?create=1");
    await user.click(screen.getByText("ticket filed"));
    expect(screen.queryByText("ticket fields")).not.toBeInTheDocument();
    expect(addresses).toEqual([""]);
  });

  it("opens it from the empty list too", async () => {
    const user = userEvent.setup();
    renderPage(true);
    await user.click(screen.getByText("empty list: new ticket"));
    expect(screen.getByText("ticket fields")).toBeInTheDocument();
  });

  it("offers nothing to an account that cannot file tickets", () => {
    renderPage(false);
    expect(screen.queryByRole("button", { name: "新建工单" })).not.toBeInTheDocument();
    expect(screen.queryByText("empty list: new ticket")).not.toBeInTheDocument();
    expect(screen.getByText("figures")).toBeInTheDocument();
  });
});
