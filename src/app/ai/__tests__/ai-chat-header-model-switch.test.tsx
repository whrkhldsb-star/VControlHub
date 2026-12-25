import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiChatHeader } from "../ai-chat-header";
import type { ConvItem } from "../ai-types";

const conversation: ConvItem = {
  id: "conv-1", title: "上线 nginx", providerId: "p", model: "gpt-4o", systemPrompt: null, temperature: 0.7, maxTokens: 4096,
  topP: 1, frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true,
  createdBy: "u", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", provider: null,
};
const SAVED_LIST_NOTE = "提供商这次没有给出模型清单，这里列出的是上次保存的清单。";

function openModelSwitch(modelsFallbackReason: string | null) {
  const onQuickSwitchModel = vi.fn();
  render(
    <AiChatHeader
      activeConv={conversation}
      activeProvider={null}
      currentModelCaps={{ vision: false, document: false, video: false, audio: false }}
      modelList={[{ id: "gpt-4o", name: "gpt-4o" }, { id: "gpt-4o-mini", name: "gpt-4o-mini" }]}
      modelsFallbackReason={modelsFallbackReason}
      onQuickSwitchModel={onQuickSwitchModel}
      onToggleSidebar={vi.fn()}
      onToggleSettings={vi.fn()}
      onClearMessages={vi.fn()}
      onRenameConv={vi.fn()}
      onExportConv={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /gpt-4o/ }));
  return onQuickSwitchModel;
}

describe("the conversation header's quick model switch", () => {
  it("says the models are the saved list when the provider did not give its own, and still switches", () => {
    const onQuickSwitchModel = openModelSwitch("提供商拒绝访问（401）。请检查 API Key。");
    expect(screen.getByText(SAVED_LIST_NOTE)).toBeVisible();
    expect(screen.getByText("提供商拒绝访问（401）。请检查 API Key。")).toBeVisible();
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "gpt-4o-mini" }));
    expect(onQuickSwitchModel).toHaveBeenCalledWith("gpt-4o-mini");
  });

  it("adds no note to a list the provider gave", () => {
    openModelSwitch(null);
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByText(SAVED_LIST_NOTE)).toBeNull();
  });
});
