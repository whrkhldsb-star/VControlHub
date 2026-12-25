import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AppSidebar } from "../app-sidebar";
import { GlobalSearch } from "../global-search";
import { KeyboardShortcuts } from "../keyboard-shortcuts";
import { findNavLocation } from "../nav-items";
import { NavigationVisibilityProvider } from "../navigation-visibility";

const navigation = vi.hoisted(() => ({ pathname: "/media", push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname, useRouter: () => navigation }));
vi.mock("../customer-switcher", () => ({ CustomerSwitcher: () => null }));

beforeEach(() => { navigation.pathname = "/media"; });
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ["vch:nav-pins", "vch:nav-groups", "vch:recent-pages"]) localStorage.removeItem(key);
});

function sidebar(hiddenPages: string[]) {
  return (
    <NavigationVisibilityProvider hiddenPages={hiddenPages}>
      <AppSidebar username="admin" quickServices={[{ slug: "test", name: "Library", icon: "", path: "https://example.org" }]} />
    </NavigationVisibilityProvider>
  );
}

it("removes hidden links, pins, service shortcuts and empty groups from both menus while keeping the breadcrumb", () => {
  localStorage.setItem("vch:nav-pins", JSON.stringify(["/media"]));
  localStorage.setItem("vch:nav-groups", JSON.stringify({ files: true, apps: true }));
  const view = render(sidebar([]));
  expect(screen.getAllByText("媒体库")).toHaveLength(4);
  expect(screen.getAllByText("Library")).toHaveLength(2);
  view.rerender(sidebar(["/media", "/quick-services", "/deployments", "/docker"]));
  for (const menu of document.querySelectorAll<HTMLElement>("[data-app-sidebar]")) {
    expect(within(menu).getByText("文件管理")).toBeInTheDocument();
    for (const name of ["媒体库", "收藏", "应用", "Library", "快捷服务"]) {
      expect(within(menu).queryByText(name)).not.toBeInTheDocument();
    }
  }
  expect(findNavLocation("/media")?.item.labelKey).toBe("nav.media");
  view.rerender(sidebar([]));
  expect(screen.getAllByText("媒体库")).toHaveLength(4);
});

it("refreshes a retained layout on the next navigation after another tab saved", () => {
  const view = render(sidebar([]));
  fireEvent(window, new StorageEvent("storage", { key: "vch:navigation-changed", newValue: "1" }));
  expect(navigation.refresh).not.toHaveBeenCalled();
  navigation.pathname = "/servers";
  view.rerender(sidebar([]));
  navigation.pathname = "/files";
  view.rerender(sidebar([]));
  expect(navigation.refresh).toHaveBeenCalledTimes(1);
});

it("leaves hidden pages out of recent pages, search tasks and resource destinations without hiding a sibling", async () => {
  localStorage.setItem("vch:recent-pages", JSON.stringify(["/ai"]));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: [
    { label: "Hidden workflow", category: "playbook", href: "/playbooks?highlight=job" },
    { label: "Visible machine", category: "server", href: "/servers?query=node" },
  ] })));
  render(
    <SessionGateProvider value={gateFromRoles(["admin"])}>
      <NavigationVisibilityProvider hiddenPages={["/ai", "/playbooks"]}>
        <GlobalSearch />
      </NavigationVisibilityProvider>
    </SessionGateProvider>,
  );
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const input = await screen.findByRole("combobox");
  expect(screen.queryByText("最近访问")).not.toBeInTheDocument();
  expect(screen.queryByText("AI 助手")).not.toBeInTheDocument();
  expect(screen.queryByText("配置 AI 模型")).not.toBeInTheDocument();
  expect(screen.getByText("智能运维")).toBeInTheDocument();
  await userEvent.setup().type(input, "node");
  expect(await screen.findByText("Visible machine")).toBeInTheDocument();
  expect(screen.queryByText("Hidden workflow")).not.toBeInTheDocument();
});

it("removes a hidden shortcut from both its help and the key handler, including after a refresh", async () => {
  const shortcuts = (hiddenPages: string[]) => (
    <NavigationVisibilityProvider hiddenPages={hiddenPages}><KeyboardShortcuts /></NavigationVisibilityProvider>
  );
  const view = render(shortcuts([]));
  const go = (key: string) => {
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key });
  };
  go("i");
  expect(navigation.push).toHaveBeenCalledWith("/ai");
  navigation.push.mockClear();
  view.rerender(shortcuts(["/ai"]));
  go("i");
  expect(navigation.push).not.toHaveBeenCalled();
  go("d");
  expect(navigation.push).toHaveBeenCalledWith("/dashboard");
  fireEvent.keyDown(window, { key: "?" });
  const help = await screen.findByRole("dialog");
  expect(within(help).queryByText("AI 助手")).not.toBeInTheDocument();
  expect(within(help).getByText("仪表盘")).toBeInTheDocument();
});
