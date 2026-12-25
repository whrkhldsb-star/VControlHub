import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { MORE_ACTIONS } from "@/test/row-actions";
import { RowActions } from "../row-actions-menu";

describe("RowActions", () => {
  it("shows one action on the row and the others in its menu, the dangerous ones last and set apart", async () => {
    const actor = userEvent.setup();
    const run = vi.fn();
    const remove = vi.fn();
    render(
      <RowActions
        name="Nightly backup"
        primary={{ label: "Run now", onSelect: run }}
        items={[
          { label: "Delete", onSelect: remove, danger: true },
          { label: "Edit", onSelect: vi.fn() },
          { label: "Pause", onSelect: vi.fn() },
        ]}
      />,
      { locale: "en" },
    );

    const row = screen.getByRole("button", { name: "Run now" }).closest("[data-row-actions]") as HTMLElement;
    expect(within(row).getAllByRole("button").map((button) => button.textContent || button.getAttribute("aria-label")))
      .toEqual(["Run now", "More actions for Nightly backup"]);
    await actor.click(screen.getByRole("button", { name: "Run now" }));
    expect(run).toHaveBeenCalledOnce();

    await actor.click(screen.getByRole("button", { name: MORE_ACTIONS }));
    const menu = screen.getByRole("menu", { name: "More actions for Nightly backup" });
    expect(Array.from(menu.children, (child) => child.getAttribute("role") === "separator" ? "—" : child.textContent))
      .toEqual(["Edit", "Pause", "—", "Delete"]);
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).toHaveAttribute("data-danger");
    await actor.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    expect(remove).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("leaves out what the row does not offer, and draws nothing when it offers nothing", () => {
    const { container, rerender } = render(
      <RowActions name="alice" primary={false} items={[null, false, { label: "Rename", onSelect: vi.fn() }]} />,
      { locale: "en" },
    );
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: MORE_ACTIONS })).toBeInTheDocument();

    rerender(<RowActions name="alice" primary={null} items={[false, null]} />);
    expect(container.querySelector("[data-row-actions]")).toBeNull();
    expect(screen.queryByRole("button", { name: MORE_ACTIONS })).not.toBeInTheDocument();
  });

  it("keeps a disabled item in the menu with its reason, and marks the row busy while an item's request runs", async () => {
    const actor = userEvent.setup();
    const { rerender } = render(
      <RowActions name="Cleanup" items={[{ label: "Edit", onSelect: vi.fn(), disabled: true, note: "Save or cancel the form above first" }]} />,
      { locale: "en" },
    );
    await actor.click(screen.getByRole("button", { name: MORE_ACTIONS }));
    const edit = screen.getByRole("menuitem", { name: /^Edit/ });
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveTextContent("Save or cancel the form above first");
    await actor.keyboard("{Escape}");

    rerender(<RowActions name="Cleanup" items={[{ label: "Pause", onSelect: vi.fn(), busy: true }]} />);
    expect(screen.getByRole("button", { name: MORE_ACTIONS })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: MORE_ACTIONS })).toBeDisabled();
  });

  it("goes to another page with a link, on the row and in the menu", async () => {
    const actor = userEvent.setup();
    render(
      <RowActions
        name="Restart nginx"
        primary={{ label: "Review", href: "/requests?requestId=cmd_1" }}
        items={[{ label: "Run again…", href: "/commands?fromRequestId=cmd_1" }]}
      />,
      { locale: "en" },
    );
    expect(screen.getByRole("link", { name: "Review" })).toHaveAttribute("href", "/requests?requestId=cmd_1");
    await actor.click(screen.getByRole("button", { name: MORE_ACTIONS }));
    expect(screen.getByRole("menuitem", { name: "Run again…" })).toHaveAttribute("href", "/commands?fromRequestId=cmd_1");
  });
});
