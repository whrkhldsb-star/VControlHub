import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModalShell } from "../modal-shell";
import { AnchoredMenu, Menu, MenuItem, type MenuAnchor } from "../ui/menu";

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

function mockPanelSize(width: number, height: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("role") === "menu") return { width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    if (this.dataset.anchor === "button") return { width: 32, height: 32, top: 100, left: 300, right: 332, bottom: 132, x: 300, y: 100, toJSON: () => ({}) } as DOMRect;
    return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
}

function Harness({ anchor: initial, onSelect = vi.fn() }: { anchor: MenuAnchor | null; onSelect?: () => void }) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(initial);
  return (
    <>
      <p>outside</p>
      <AnchoredMenu anchor={anchor} label="Actions" onClose={() => setAnchor(null)}>
        <MenuItem onSelect={onSelect}>Rename</MenuItem>
        <MenuItem onSelect={() => undefined}>Delete</MenuItem>
      </AnchoredMenu>
    </>
  );
}

describe("AnchoredMenu", () => {
  afterEach(() => vi.restoreAllMocks());

  it("announces one of several choices as checked or not, and still reaches it with the arrow keys", () => {
    // The drive's sort menu marked the current choice with a "✓" character at the end of its label.
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    function Sort() {
      const [anchor, setAnchor] = useState<MenuAnchor | null>({ x: 10, y: 10 });
      return (
        <AnchoredMenu anchor={anchor} label="Sort" onClose={() => setAnchor(null)}>
          <MenuItem onSelect={() => undefined} checked>Name</MenuItem>
          <MenuItem onSelect={() => undefined} checked={false}>Size</MenuItem>
          <MenuItem onSelect={() => undefined}>Refresh</MenuItem>
        </AnchoredMenu>
      );
    }
    render(<Sort />);
    expect(screen.getByRole("menuitemradio", { name: "Name" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Size" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("menuitem", { name: "Refresh" })).not.toHaveAttribute("aria-checked");
    expect(screen.getByRole("menuitemradio", { name: "Name" }).textContent).toBe("Name");
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Name" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Size" }));
  });

  it("opens at the pointer, in a body portal, with the first item focused", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const { container } = render(<Harness anchor={{ x: 120, y: 200 }} />);
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(container.contains(menu)).toBe(false);
    expect(menu.style.position).toBe("fixed");
    expect(menu.style.left).toBe("120px");
    expect(menu.style.top).toBe("204px");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Rename" }));
  });

  it("flips above and inside the viewport near the bottom-right corner", () => {
    setViewport(400, 300);
    mockPanelSize(180, 120);
    render(<Harness anchor={{ x: 390, y: 290 }} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.top).toBe(`${290 - 4 - 120}px`);
    expect(menu.style.left).toBe(`${400 - 8 - 180}px`);
  });

  it("treats the top of the phone's tab bar as the bottom of the screen", () => {
    setViewport(390, 844);
    const tabBar = document.createElement("nav");
    tabBar.setAttribute("data-mobile-nav", "");
    document.body.append(tabBar);
    const button = document.createElement("button");
    document.body.append(button);
    let barHeight = 57;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const rect = (top: number, left: number, width: number, height: number) =>
        ({ top, left, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this.getAttribute("role") === "menu") return rect(0, 0, 180, 120);
      if (this === button) return rect(660, 300, 32, 32);
      if (this === tabBar) return rect(844 - barHeight, 0, 390, barHeight);
      return rect(0, 0, 0, 0);
    });
    try {
      // Below the button the menu would end at 816, inside the screen but behind the bar (from 787).
      const shown = render(<Harness anchor={button} />);
      expect(screen.getByRole("menu").style.top).toBe(`${660 - 4 - 120}px`);
      shown.unmount();
      // On a wide screen the bar is hidden and measures nothing: the menu opens below.
      barHeight = 0;
      render(<Harness anchor={button} />);
      expect(screen.getByRole("menu").style.top).toBe(`${692 + 4}px`);
    } finally {
      tabBar.remove();
      button.remove();
    }
  });

  it("focuses the first item only once the panel shows: a hidden element cannot take focus", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const visibilityAtFocus: string[] = [];
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
      visibilityAtFocus.push(this.closest<HTMLElement>("[role=menu]")?.style.visibility ?? "");
    });
    render(<Harness anchor={{ x: 10, y: 10 }} />);
    expect(visibilityAtFocus).toEqual(["visible"]);
  });

  it("lines a button's menu up with the button's right edge", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const button = document.createElement("button");
    button.dataset.anchor = "button";
    document.body.append(button);
    render(<Harness anchor={button} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe(`${332 - 180}px`);
    expect(menu.style.top).toBe("136px");
    button.remove();
  });

  it("moves with the arrow keys and closes on Escape, a choice or an outside press", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const onSelect = vi.fn();
    const first = render(<Harness anchor={{ x: 10, y: 10 }} onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Rename" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    first.unmount();

    const second = render(<Harness anchor={{ x: 10, y: 10 }} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    second.unmount();

    render(<Harness anchor={{ x: 10, y: 10 }} />);
    fireEvent.pointerDown(screen.getByText("outside"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opened in a dialog, it takes Escape and a press beside it, and the dialog stays until it is meant", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const closeDialog = vi.fn();
    function Details() {
      const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
      return (
        <ModalShell open onClose={closeDialog} label="Server details">
          <p>details</p>
          <button type="button" onClick={(event) => setAnchor(event.currentTarget)}>More</button>
          <AnchoredMenu anchor={anchor} label="Actions" onClose={() => setAnchor(null)}>
            <MenuItem onSelect={() => undefined}>Disable</MenuItem>
          </AnchoredMenu>
        </ModalShell>
      );
    }
    render(<Details />);
    const more = screen.getByRole("button", { name: "More" });

    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Disable" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(more);

    fireEvent.click(more);
    fireEvent.pointerDown(screen.getByText("details"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(closeDialog).not.toHaveBeenCalled();

    fireEvent.keyDown(more, { key: "Escape" });
    expect(closeDialog).toHaveBeenCalledOnce();
  });

  it("leaves Escape and presses to a dialog opened over it", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const closeDialog = vi.fn();
    function Panel({ confirming }: { confirming: boolean }) {
      const [anchor, setAnchor] = useState<MenuAnchor | null>({ x: 10, y: 10 });
      return (
        <>
          <AnchoredMenu anchor={anchor} label="Actions" onClose={() => setAnchor(null)}>
            <MenuItem onSelect={() => undefined}>Clear all</MenuItem>
          </AnchoredMenu>
          {confirming ? <ModalShell open onClose={closeDialog} label="Clear all?"><p>sure</p></ModalShell> : null}
        </>
      );
    }
    const { rerender } = render(<Panel confirming={false} />);
    rerender(<Panel confirming />);
    fireEvent.pointerDown(screen.getByText("sure"));
    fireEvent.keyDown(screen.getByText("sure"), { key: "Escape" });
    expect(closeDialog).toHaveBeenCalledOnce();
    expect(screen.getByRole("menu", { name: "Actions", hidden: true })).toBeInTheDocument();
  });

  it("ignores a queued scroll after opening on a button, then closes when the button moves", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    const button = document.createElement("button");
    button.dataset.anchor = "button";
    document.body.append(button);
    try {
      render(<Harness anchor={button} />);
      fireEvent.scroll(document);
      expect(screen.getByRole("menu")).toBeVisible();
      const box = button.getBoundingClientRect();
      vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ ...box, top: box.top - 20 });
      fireEvent.scroll(document);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      button.remove();
    }
  });

  it("closes when the page scrolls", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    render(<Harness anchor={{ x: 10, y: 10 }} />);
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("Menu", () => {
  afterEach(() => vi.restoreAllMocks());

  // The panel stood inside the trigger's container: a list or a card with overflow hidden cut it off.
  it("opens its panel outside the container its trigger stands in, under the trigger's start, and gives focus back", () => {
    setViewport(1000, 800);
    mockPanelSize(180, 120);
    render(
      <div data-testid="clipping" style={{ overflow: "hidden" }}>
        <Menu label="Sort" trigger="Sort">
          <MenuItem onSelect={() => undefined}>Name</MenuItem>
        </Menu>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Sort" });
    trigger.dataset.anchor = "button";
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Sort" });
    expect(screen.getByTestId("clipping")).not.toContainElement(menu);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(menu.style.left).toBe("300px");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Name" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
