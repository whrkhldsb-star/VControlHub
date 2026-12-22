import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiSidebar } from "../ai-sidebar";
import type { ConvItem } from "../ai-types";

const conversation = {
  id: "conv-1",
  title: "生产排障助手",
} as ConvItem;

function renderSidebar(matchesMobile: boolean, activeConvId: string | null = null) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockReturnValue({ matches: matchesMobile }),
  });
  const onNewConv = vi.fn();
  const onSelectConv = vi.fn();
  const onToggleSidebar = vi.fn();
  render(
    <AiSidebar
      showSidebar
      conversations={[conversation]}
      activeConvId={activeConvId}
      namesPage={activeConvId === null}
      onNewConv={onNewConv}
      onSelectConv={onSelectConv}
      onDeleteConv={vi.fn()}
      onToggleSidebar={onToggleSidebar}
      onToggleProviders={vi.fn()}
    />,
  );
  return { onNewConv, onSelectConv, onToggleSidebar };
}

describe("AiSidebar", () => {
  it("closes the conversation drawer after selecting a conversation on mobile", async () => {
    const user = userEvent.setup();
    const { onSelectConv, onToggleSidebar } = renderSidebar(true);

    const conversationButton = screen.getByRole("button", { name: "生产排障助手" });
    conversationButton.focus();
    await user.keyboard("{Enter}");

    expect(onSelectConv).toHaveBeenCalledWith("conv-1");
    expect(onToggleSidebar).toHaveBeenCalledWith(false);
  });

  it("shows a phone the conversation it just started instead of the drawer over it", async () => {
    const { onNewConv, onToggleSidebar } = renderSidebar(true);
    await userEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(onNewConv).toHaveBeenCalledOnce();
    expect(onToggleSidebar).toHaveBeenCalledWith(false);
  });

  it("keeps the conversation sidebar open after selection on desktop", async () => {
    const user = userEvent.setup();
    const { onSelectConv, onToggleSidebar } = renderSidebar(false);

    await user.click(screen.getByText("生产排障助手"));

    expect(onSelectConv).toHaveBeenCalledWith("conv-1");
    expect(onToggleSidebar).not.toHaveBeenCalled();
  });

  it("names the page while no conversation is open", () => {
    renderSidebar(false);
    expect(screen.getByRole("heading", { level: 1, name: "AI 助手" })).toBeInTheDocument();
  });

  it("gives the page's heading to an open conversation's title", () => {
    renderSidebar(false, "conv-1");
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "AI 助手" })).toBeInTheDocument();
  });
});
