import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

import { ActionButton } from "../action-button";
import { ToastProvider } from "../toast-provider";

describe("ActionButton", () => {
  it("renders with data-action-button and default variant=primary", () => {
    render(<ActionButton>Save</ActionButton>);
    const btn = screen.getByRole("button", { name: "Save" });
    expect(btn.hasAttribute("data-action-button")).toBe(true);
    expect(btn.getAttribute("data-variant")).toBe("primary");
    expect(btn.getAttribute("type")).toBe("button");
  });

  it("honors variant=outline", () => {
    render(<ActionButton variant="outline">Cancel</ActionButton>);
    expect(screen.getByRole("button").getAttribute("data-variant")).toBe("outline");
  });

  it("honors variant=ghost", () => {
    render(<ActionButton variant="ghost">More</ActionButton>);
    expect(screen.getByRole("button").getAttribute("data-variant")).toBe("ghost");
  });

  it("honors semantic success/danger/secondary variants", () => {
    const { rerender } = render(<ActionButton variant="success">OK</ActionButton>);
    expect(screen.getByRole("button").getAttribute("data-variant")).toBe("success");
    rerender(<ActionButton variant="danger">Del</ActionButton>);
    expect(screen.getByRole("button").getAttribute("data-variant")).toBe("danger");
    rerender(<ActionButton variant="secondary">Skip</ActionButton>);
    expect(screen.getByRole("button").getAttribute("data-variant")).toBe("secondary");
  });

  it("passes through onClick, type=submit, and disabled", () => {
    let clicked = 0;
    render(
      <ActionButton type="submit" disabled onClick={() => clicked++}>
        Submit
      </ActionButton>,
    );
    const btn = screen.getByRole("button");
    expect(btn.getAttribute("type")).toBe("submit");
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });

  it("does not lose extra className when provided", () => {
    render(<ActionButton className="w-full">Full</ActionButton>);
    expect(screen.getByRole("button").className).toContain("w-full");
  });
});

describe("ActionButton with a blocked reason", () => {
  const reason = "Only files on a local node can be compressed here.";

  it("stays reachable, looks disabled and keeps the reason as its title", () => {
    renderWithI18n(<ToastProvider><ActionButton blockedReason={reason}>Compress</ActionButton></ToastProvider>);
    const button = screen.getByRole("button", { name: "Compress" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("title")).toBe(reason);
  });

  it("does nothing but tell the reason when pressed, on a phone as on a desktop", () => {
    const pressed = vi.fn();
    const submitted = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    renderWithI18n(
      <ToastProvider>
        <form onSubmit={submitted}>
          <ActionButton type="submit" blockedReason={reason} onClick={pressed}>Compress</ActionButton>
        </form>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Compress" }));
    expect(pressed).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain(reason);
  });

  it("a busy button is disabled outright, the reason still its title", () => {
    renderWithI18n(<ToastProvider><ActionButton blockedReason={reason} disabled>Compress</ActionButton></ToastProvider>);
    const button = screen.getByRole("button", { name: "Compress" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe(reason);
  });

  it("without a provider a press still does nothing", () => {
    const pressed = vi.fn();
    render(<ActionButton blockedReason={reason} onClick={pressed}>Compress</ActionButton>);
    fireEvent.click(screen.getByRole("button", { name: "Compress" }));
    expect(pressed).not.toHaveBeenCalled();
  });
});
