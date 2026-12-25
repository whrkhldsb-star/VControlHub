import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const { post, refresh } = vi.hoisted(() => ({ post: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));

import { ReviewCommandForm } from "../review-command-form";

describe("ReviewCommandForm", () => {
  it("keeps the comment when the decision was not taken", async () => {
    // React clears the fields of a form whose action has answered, a refusal included.
    post.mockRejectedValueOnce(new Error("不能审批自己提交的请求"));
    renderWithI18n(<ReviewCommandForm commandRequestId="cmd_1" />);
    const comment = screen.getByLabelText("审批意见");
    fireEvent.change(comment, { target: { value: "窗口期外，先不执行" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "拒绝请求" }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(await screen.findByText("不能审批自己提交的请求")).toBeInTheDocument();
    expect(comment).toHaveValue("窗口期外，先不执行");
  });

  it("requires explicit critical acknowledgement before approving a protected config request", () => {
    renderWithI18n(<ReviewCommandForm commandRequestId="cmd_prot" requiresCriticalAck riskAckKind="protected_config" />);
    const approveBtn = screen.getByRole("button", { name: "批准执行" });
    const rejectBtn = screen.getByRole("button", { name: "拒绝请求" });
    const checkbox = screen.getByRole("checkbox", { name: /受保护的敏感配置文件/ });

    expect(approveBtn).toBeDisabled();
    expect(rejectBtn).not.toBeDisabled();

    fireEvent.click(checkbox);
    expect(approveBtn).not.toBeDisabled();
  });

  it.each([
    ["critical", /严重/],
    ["denylisted", /黑名单/],
  ] as const)("S1-P2-3: words the acknowledgement for a %s command and blocks approval until it is ticked", (kind, wording) => {
    renderWithI18n(<ReviewCommandForm commandRequestId="cmd_risk" requiresCriticalAck riskAckKind={kind} />);
    const checkbox = screen.getByRole("checkbox", { name: wording });
    expect(checkbox).toHaveAttribute("name", "acknowledgeCritical");
    expect(screen.getByRole("button", { name: "批准执行" })).toBeDisabled();
    // Rejecting a dangerous command never needs the acknowledgement.
    expect(screen.getByRole("button", { name: "拒绝请求" })).not.toBeDisabled();
    fireEvent.click(checkbox);
    expect(screen.getByRole("button", { name: "批准执行" })).not.toBeDisabled();
  });

  it("words an acknowledgement asked for without a reason as a critical command, not a protected file", () => {
    renderWithI18n(<ReviewCommandForm commandRequestId="cmd_risk" requiresCriticalAck />);
    expect(screen.getByRole("checkbox", { name: "我已确认：这条命令被评为“严重”风险，仍然批准执行。" })).not.toBeChecked();
    expect(screen.queryByText(/受保护的敏感配置文件/)).not.toBeInTheDocument();
  });
});
