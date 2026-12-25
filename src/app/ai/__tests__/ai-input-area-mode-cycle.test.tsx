import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiInputArea } from "../ai-input-area";
import type { ConvItem } from "../ai-types";
import type { UseFileAttachmentsReturn } from "../hooks/use-file-attachments";

const conv: ConvItem = {
  id: "conv-1", title: "t", providerId: "p", model: "gpt-4o-mini", systemPrompt: null, temperature: 0.7, maxTokens: 4096,
  topP: 1, frequencyPenalty: 0, presencePenalty: 0, enableVision: false, hostingEnabled: true, automationMode: "ASSISTED",
  createdBy: "u", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  provider: { id: "p", name: "OpenAI", type: "OPENAI_COMPATIBLE" },
};

const attachments: UseFileAttachmentsReturn = {
  fileAttachments: [],
  fileRejectionMsg: null,
  clearRejection: vi.fn(),
  handleFileSelect: vi.fn(),
  handlePaste: vi.fn(),
  handleDrop: vi.fn(),
  handleDragOver: vi.fn(),
  clearAttachments: vi.fn(),
  setFileAttachments: vi.fn(),
};

function renderComposer(props: Partial<Parameters<typeof AiInputArea>[0]> = {}) {
  return render(
    <AiInputArea
      input=""
      setInput={vi.fn()}
      streaming={false}
      activeConv={conv}
      currentModelCaps={{ vision: false, document: false, video: false, audio: false }}
      textareaRef={createRef<HTMLTextAreaElement>()}
      fileInputRef={createRef<HTMLInputElement>()}
      fileAttachmentsState={attachments}
      handleSend={vi.fn()}
      handleStopGeneration={vi.fn()}
      {...props}
    />,
  );
}

describe("AiInputArea keyboard navigation", () => {
  it("moves reverse focus from a nonempty draft to its preceding control", async () => {
    const user = userEvent.setup();
    const handleSend = vi.fn();
    renderComposer({ input: "A draft", handleSend });
    const textarea = screen.getByRole("textbox", { name: "消息输入" });
    await user.click(textarea);
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: /上传/ })).toHaveFocus();
    expect(textarea).toHaveValue("A draft");
    expect(handleSend).not.toHaveBeenCalled();
  });

  it("does not send during IME composition", () => {
    const handleSend = vi.fn();
    renderComposer({ handleSend });
    const textarea = screen.getByRole("textbox", { name: "消息输入" });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(handleSend).not.toHaveBeenCalled();
  });

  it("draws the toolbar (pins and mode switcher) above the message box", () => {
    renderComposer({ toolbar: <div data-testid="composer-toolbar">toolbar</div> });
    expect(screen.getByTestId("composer-toolbar")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "消息输入" })).not.toHaveAttribute("aria-keyshortcuts");
  });
});
