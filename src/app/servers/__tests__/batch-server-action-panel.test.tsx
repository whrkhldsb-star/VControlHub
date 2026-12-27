import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

vi.mock("@/components/command/inventory-actions", () => ({
  loadServerOperationTargets: async () => ({
    rows: [
      { id: "srv_1", name: "香港生产节点", host: "203.0.113.1", enabled: true, available: true, reason: null },
      { id: "srv_2", name: "东京生产节点", host: "203.0.113.2", enabled: true, available: true, reason: null },
    ],
    enabledCount: 2, total: 2, page: 1, pageSize: 24,
  }),
}));

import { BatchServerActionPanel } from "../batch-server-action-panel";

async function disable(name: string) {
  fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(name) }));
  fireEvent.click(screen.getByRole("button", { name: "停用服务器" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认停用 1 台服务器" }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("BatchServerActionPanel", () => {
  beforeEach(() => {
    post.mockReset();
  });

  it("asks before disabling, with the way back where the first press was", async () => {
    // The second step was the same words on a button in the same place: a double click went through both.
    renderWithI18n(<BatchServerActionPanel />);
    await screen.findByText("香港生产节点");
    fireEvent.click(screen.getByRole("checkbox", { name: /香港生产节点/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /东京生产节点/ }));
    fireEvent.click(screen.getByRole("button", { name: "停用服务器" }));

    const confirm = screen.getByRole("button", { name: "确认停用 2 台服务器" });
    expect(screen.getByText("将停用以下 2 台服务器")).toBeVisible();
    expect(screen.getByRole("button", { name: "从选择中移除 东京生产节点（203.0.113.2）" })).toBeEnabled();
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(cancel.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "停用服务器" })).not.toBeInTheDocument();

    fireEvent.click(cancel);
    expect(screen.getByRole("button", { name: "停用服务器" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /香港生产节点/ })).toBeChecked();
    expect(post).not.toHaveBeenCalled();
  });

  it("requires a fresh review when the set of servers changes during confirmation", async () => {
    renderWithI18n(<BatchServerActionPanel />);
    await screen.findByRole("checkbox", { name: /香港生产节点/ });
    fireEvent.click(screen.getByRole("button", { name: "选择本页" }));
    fireEvent.click(screen.getByRole("button", { name: "停用服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "从选择中移除 香港生产节点（203.0.113.1）" }));
    expect(screen.queryByRole("button", { name: /确认停用/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: /东京生产节点/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "停用服务器" }));
    expect(screen.getByRole("button", { name: "确认停用 1 台服务器" })).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
  });

  it("clears the selection after every batch, also when two batches end with the same sentence", async () => {
    // A new object for each call, as an action's answer is.
    post.mockImplementation(async () => ({ success: "已停用 1 台节点" }));
    renderWithI18n(<BatchServerActionPanel />);
    await screen.findByText("香港生产节点");

    await disable("香港生产节点");
    expect(screen.getByRole("checkbox", { name: /香港生产节点/ })).not.toBeChecked();

    await disable("东京生产节点");
    expect(post).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("checkbox", { name: /东京生产节点/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "停用服务器" })).toBeDisabled();
  });
});
