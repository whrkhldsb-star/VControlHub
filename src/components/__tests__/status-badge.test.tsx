import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { StatusBadge } from "@/components/status-badge";

describe("StatusBadge", () => {
  it("renders semantic tone and standard pill chrome", () => {
    render(<StatusBadge tone="success">Healthy</StatusBadge>);
    const badge = screen.getByText("Healthy");
    expect(badge).toHaveAttribute("data-status-badge");
    expect(badge).toHaveAttribute("data-tone", "success");
    expect(badge.className).toContain("text-[var(--success)]");
  });

  it("keeps its words on one line and its own width beside a long title or in a stretching column", () => {
    render(
      <div className="flex flex-col">
        <StatusBadge tone="warning">等待处理</StatusBadge>
      </div>,
    );
    const badge = screen.getByText("等待处理");
    expect(badge).toHaveClass("whitespace-nowrap", "shrink-0", "w-fit");
  });

  it("supports the larger list badge size", () => {
    render(<StatusBadge size="md">Active</StatusBadge>);
    expect(screen.getByText("Active").className).toContain("px-2.5");
  });
});
