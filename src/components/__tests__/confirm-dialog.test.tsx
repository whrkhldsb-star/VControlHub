import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "../confirm-dialog";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

describe("ConfirmDialog", () => {
  it("provides a named modal and handles confirm and backdrop cancellation", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<ConfirmDialog open title="删除项目" description="此操作不可撤销" cancelLabel="取消" confirmLabel="删除" onCancel={onCancel} onConfirm={onConfirm} />);

    const dialog = screen.getByRole("dialog", { name: "删除项目" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(onConfirm).toHaveBeenCalledOnce();

    await user.click(dialog.parentElement!);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("does not close from the backdrop when that behavior is disabled", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(<ConfirmDialog open title="确认" description="继续吗" cancelLabel="取消" confirmLabel="继续" onCancel={onCancel} onConfirm={vi.fn()} closeOnBackdrop={false} />);
    await user.click(screen.getByRole("dialog").parentElement!);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps the dialog open under Escape while busy", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        busy
        title="删除中"
        description="请稍候"
        cancelLabel="取消"
        confirmLabel="删除"
        onCancel={onCancel}
        onConfirm={vi.fn()}
      />,
    );
    await user.keyboard("{Escape}");
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "删除中" })).toHaveAttribute("aria-busy", "true");
  });

  it("stays busy while an asynchronous confirm runs: no second run, no way out until it settles", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    let finish!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<ConfirmDialog open title="删除项目" cancelLabel="取消" confirmLabel="删除" onCancel={onCancel} onConfirm={onConfirm} />);

    await user.click(screen.getByRole("button", { name: "删除" }));
    const dialog = screen.getByRole("dialog", { name: "删除项目" });
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除" })).toBeDisabled();
    await user.keyboard("{Escape}");
    await user.click(dialog.parentElement!);
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).toHaveBeenCalledOnce();

    await act(async () => finish());
    expect(dialog).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("button", { name: "取消" })).toBeEnabled();
  });

  it("says what it is doing on the confirm button while busy", async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    render(<ConfirmDialog open title="删除项目" cancelLabel="取消" confirmLabel="删除" busyLabel="删除中…" onCancel={vi.fn()}
      onConfirm={() => new Promise<void>((resolve) => { finish = resolve; })} />);

    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByRole("button", { name: "删除中…" })).toBeDisabled();
    await act(async () => finish());
    expect(screen.getByRole("button", { name: "删除" })).toBeEnabled();
  });

  it("shows why an asynchronous confirm failed and stays open for another try", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn()
      .mockRejectedValueOnce(new Error("权限不足"))
      .mockRejectedValueOnce("not an error")
      .mockResolvedValueOnce(undefined);
    render(<ConfirmDialog open title="删除项目" cancelLabel="取消" confirmLabel="删除" errorFallback="删除失败" onCancel={vi.fn()} onConfirm={onConfirm} />);

    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("权限不足")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("删除失败")).toBeInTheDocument();
    expect(screen.queryByText("权限不足")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByText("删除失败")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "删除项目" })).toBeInTheDocument();
  });

  it("opens again without the last attempt's error, and lets the caller's error take its place", async () => {
    const user = userEvent.setup();
    const props = { title: "删除项目", cancelLabel: "取消", confirmLabel: "删除", onCancel: vi.fn(), onConfirm: vi.fn().mockRejectedValue(new Error("冲突")) };
    const { rerender } = render(<ConfirmDialog open {...props} />);
    await user.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByText("冲突")).toBeInTheDocument();

    rerender(<ConfirmDialog open {...props} error="名称不匹配" />);
    expect(screen.getByText("名称不匹配")).toBeInTheDocument();
    expect(screen.queryByText("冲突")).not.toBeInTheDocument();

    rerender(<ConfirmDialog open={false} {...props} />);
    rerender(<ConfirmDialog open {...props} />);
    expect(screen.queryByText("冲突")).not.toBeInTheDocument();
  });
});
