import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const run = vi.hoisted(() => ({ current: { status: "idle" } as Record<string, unknown> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), usePathname: () => "/servers", useSearchParams: () => new URLSearchParams() }));
vi.mock("../server-connection-action", () => ({ ServerConnectionAction: () => null }));
vi.mock("../server-terminal-button", () => ({ ServerTerminalButton: () => null }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("../use-server-diagnostics", () => ({ useServerDiagnostics: () => ({ diagnosticRun: run.current, runRealtimeDiagnostics: vi.fn() }) }));

import { ServerOverviewCard } from "../server-overview-card";
import { ServerInventory } from "../server-inventory";
import type { ServerInventoryData } from "@/lib/server/inventory";
import { detailsServer } from "./server-fixture";

const server = detailsServer({ id: "s1", name: "web-1", host: "192.0.2.9" });

describe("server details location", () => {
  it("keeps the open dialog mounted when a save refreshes the inventory with its new serverId", () => {
    const previous = window.location.href;
    const state = window.history.state;
    const inventory = {
      servers: [server], stats: { total: 1, matching: 1 }, pageSize: 12,
      query: { query: "", status: "all", mode: "all", operatingSystem: "all", page: 1 },
    } as ServerInventoryData;
    const list = (serverId: string) => (
      <ServerInventory inventory={{ ...inventory, serverId }} canManageServers canUseSshTerminal />
    );
    try {
      window.history.replaceState({}, "", "/servers");
      const view = renderWithI18n(list(""));
      fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
      const dialog = screen.getByRole("dialog", { name: "web-1" });
      view.rerender(list("s1"));
      expect(screen.getByRole("dialog", { name: "web-1" })).toBe(dialog);
      view.rerender(list(""));
      expect(screen.queryByRole("dialog")).toBeNull();
      view.rerender(list("s1"));
      expect(screen.getByRole("dialog", { name: "web-1" })).toBeVisible();
    } finally {
      window.history.replaceState(state, "", previous);
    }
  });

  it.each([false, true])("restores the filter, page and tab when closing (deep link: %s)", deepLink => {
    const previous = window.location.href;
    const state = window.history.state;
    const list = "/servers?query=prod&page=3#servers-nodes";
    const details = "/servers?query=prod&page=3&serverId=s1#servers-nodes";
    const reloadInventory = vi.fn();
    try {
      window.history.replaceState({ marker: "inventory" }, "", deepLink ? details : list);
      renderWithI18n(<ServerOverviewCard server={server} canManageServers canUseSshTerminal
        openDetails={deepLink} onCloseDetails={deepLink ? reloadInventory : undefined} />);
      if (!deepLink) fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
      expect(window.location.href).toBe(new URL(details, previous).href);
      const dialog = within(screen.getByRole("dialog", { name: "web-1" }));
      fireEvent.click(dialog.getByRole("button", { name: "收起详情" }));
      expect(window.location.href).toBe(new URL(list, previous).href);
      expect(window.history.state.marker).toBe("inventory");
      expect(reloadInventory).toHaveBeenCalledTimes(deepLink ? 1 : 0);
    } finally {
      window.history.replaceState(state, "", previous);
    }
  });
});

describe("a server card's live state", () => {
  it("[F-21] calls a server whose host answers while its login fails not manageable, with the reason", () => {
    run.current = { status: "error", message: "SSH 登录被拒绝：用户名、密码或密钥不对。", checkedAt: "12:00", unmanageable: true };
    renderWithI18n(<ServerOverviewCard server={server} canManageServers canUseSshTerminal />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("无法管理");
    expect(status).toHaveAttribute("title", "主机有回应，但平台登录不上，在这台服务器上什么也执行不了：SSH 登录被拒绝：用户名、密码或密钥不对。（探测于 12:00）");
  });

  it("keeps calling a server whose host does not answer offline", () => {
    run.current = { status: "error", message: "连接超时", checkedAt: "12:00", unmanageable: false };
    renderWithI18n(<ServerOverviewCard server={server} canManageServers canUseSshTerminal />);
    expect(screen.getByRole("status")).toHaveTextContent("离线");
  });
});
