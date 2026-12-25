import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/servers",
}));
vi.mock("@/lib/auth/use-gate-route", () => ({ useGateRoute: () => ({ canAny: () => true }) }));
vi.mock("@/lib/forms/navigation-request", () => ({ requestNavigation: (href: string, go: (href: string) => void) => go(href) }));

import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

describe("the page's single-key shortcuts and a remote desktop", () => {
  let host: HTMLDivElement;
  const searchOpened = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    host.innerHTML = `<div data-rdp-panel=""><div id="desktop" tabindex="0"></div></div><div id="page" tabindex="0"></div>`;
    document.body.appendChild(host);
    window.addEventListener("vcontrolhub:open-global-search", searchOpened);
  });
  afterEach(() => {
    window.removeEventListener("vcontrolhub:open-global-search", searchOpened);
    host.remove();
  });

  it("leaves '/' and 'g d' typed into a remote desktop to Windows", () => {
    render(<KeyboardShortcuts />);
    const desktop = document.getElementById("desktop")!;
    fireEvent.keyDown(desktop, { key: "/" });
    fireEvent.keyDown(desktop, { key: "g" });
    fireEvent.keyDown(desktop, { key: "d" });
    expect(searchOpened).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("still opens the search and navigates from the page itself", () => {
    render(<KeyboardShortcuts />);
    const page = document.getElementById("page")!;
    fireEvent.keyDown(page, { key: "/" });
    expect(searchOpened).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(page, { key: "g" });
    fireEvent.keyDown(page, { key: "d" });
    expect(mocks.push).toHaveBeenCalledWith("/dashboard");
  });
});
