import { act, fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const { post, refresh } = vi.hoisted(() => ({ post: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/http/api-client", async (original) => ({
	...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));

import { BatchReviewToolbar, BatchSelectCheckbox } from "../batch-review-toolbar";

function renderToolbar() {
	return renderWithI18n(
		<BatchReviewToolbar pendingIds={["c1", "c2"]}>
			<div><BatchSelectCheckbox id="c1" />重启 nginx</div>
			<div><BatchSelectCheckbox id="c2" />清理日志</div>
		</BatchReviewToolbar>,
	);
}

async function approveAll(comment: string) {
	fireEvent.click(screen.getByRole("checkbox", { name: "全选待审批请求" }));
	fireEvent.change(screen.getByLabelText("批量审批备注"), { target: { value: comment } });
	fireEvent.click(screen.getByRole("button", { name: /^批量批准/ }));
	const dialog = screen.getByRole("dialog");
	await act(async () => {
		fireEvent.click(within(dialog).getByRole("button", { name: /^批量批准/ }));
	});
}

describe("BatchReviewToolbar", () => {
	beforeEach(() => {
		post.mockReset();
	});

	it("warns and forgets the pending decision when the last requests disappear", async () => {
		const view = renderToolbar();
		fireEvent.click(screen.getByRole("checkbox", { name: "全选待审批请求" }));
		fireEvent.click(screen.getByRole("button", { name: /^批量批准/ }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		view.rerender(<BatchReviewToolbar pendingIds={[]}>{null}</BatchReviewToolbar>);
		expect(await screen.findByText("待审批请求已变化，请重新核对后确认。")).toBeInTheDocument();
		view.rerender(<BatchReviewToolbar pendingIds={["c1", "c2"]}>{null}</BatchReviewToolbar>);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(post).not.toHaveBeenCalled();
	});

	it("says why the requests that were not reviewed were refused", async () => {
		// The action answers with a reason for each request; only "1 succeeded, 1 failed" was shown.
		post.mockResolvedValue({
			success: "已批准 1 条，1 条失败",
			results: { c1: "ok", c2: "该申请已被其他审批人处理" },
		});
		renderToolbar();
		await approveAll("窗口期内");
		expect(post).toHaveBeenCalledWith("/api/commands/review", expect.objectContaining({
			commandRequestIds: ["c1", "c2"], decision: "approve",
		}), { expectedTeamId: null });
		expect(refresh).toHaveBeenCalled();
		expect(await screen.findByText("已批准 1 条，1 条失败")).toBeInTheDocument();
		expect(screen.getByText("该申请已被其他审批人处理")).toBeInTheDocument();
		// On partial failure, keep only the failed request selected so the reviewer does not lose track of it.
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
		expect(screen.getByText("已选 1 条")).toBeInTheDocument();
	});

	it("clears the comment after every reviewed batch, also when two batches end with the same sentence", async () => {
		// A new object for each call, as an action's answer is: it is read from the response every time.
		post.mockImplementation(async () => ({ success: "已批准 2 条", results: { c1: "ok", c2: "ok" } }));
		renderToolbar();
		await approveAll("第一批");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
		await approveAll("第二批");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
		fireEvent.click(screen.getByRole("checkbox", { name: "全选待审批请求" }));
		expect(screen.getByLabelText("批量审批备注")).toHaveValue("");
	});
});
