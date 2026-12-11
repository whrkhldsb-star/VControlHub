import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { AiConfigDiff } from "../ai-config-diff";
import { AiMessageList } from "../ai-message-list";
import { AiToolApprovalCard } from "../ai-tool-approval-card";
import type { ConfigPreview, HostedAction, Message, ToolApprovalNeeded } from "../ai-types";

/**
 * Fable UX audit, wave 2A — what the AI page shows for the fixes of that wave: a withheld reply's placeholder
 * (S1-P1-7), why an automatic mode still asks (S1-P1-5), the secret-line warning beside a masked diff (S1-P1-1),
 * the "writing the answer" step (S1-P1-6), a readable result in history and the capped approvals bar (polish).
 */
const listProps = {
	pendingApprovals: [] as ToolApprovalNeeded[],
	approvalBusyById: {},
	onApproval: vi.fn(),
	currentModelCaps: {} as never,
	onDrop: vi.fn(),
	onDragOver: vi.fn(),
	streaming: false,
	streamContent: "",
	streamReasoning: "",
};
const message = (overrides: Partial<Message>): Message => ({
	id: "m", conversationId: "c1", role: "assistant", content: "", reasoningContent: null, imageUrls: "[]",
	model: null, inputTokens: null, outputTokens: null, latencyMs: null, createdAt: "2026-12-08T06:00:00.000Z", ...overrides,
});
const approval = (overrides: Partial<ToolApprovalNeeded> = {}): ToolApprovalNeeded => ({
	toolCallId: "tc-1", actionId: "act-1", actionName: "Execute command", actionType: "execute_command", riskLevel: "high",
	params: { serverId: "srv-1", command: "systemctl restart nginx", reason: "reload config" }, server: { name: "web-1", host: "10.0.0.1" },
	...overrides,
});

describe("a withheld reply (S1-P1-7)", () => {
	it("says that it is withheld and why, and offers nothing to copy or regenerate", () => {
		render(<AiMessageList {...listProps} onRegenerate={vi.fn()} messages={[
			message({ id: "u", role: "user", content: "检查磁盘" }),
			message({ id: "a", withheld: true, withheldReason: "server_deleted" }),
		]} />);
		const bubble = document.querySelector("[data-withheld-reply]")!;
		expect(bubble.getAttribute("data-withheld-reply")).toBe("server_deleted");
		expect(within(bubble as HTMLElement).getByText("这条回复不再显示")).toBeInTheDocument();
		expect(within(bubble as HTMLElement).getByText(/服务器已被删除/)).toBeInTheDocument();
		// The user's own message keeps its copy button; the withheld reply has none, and nothing to regenerate.
		expect(screen.getAllByRole("button", { name: "复制消息" })).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "重新生成" })).not.toBeInTheDocument();
	});

	it("explains each reason, and falls back for one it does not know", () => {
		render(<AiMessageList {...listProps} messages={[
			message({ id: "a", withheld: true, withheldReason: "legacy_unverifiable" }),
			message({ id: "b", withheld: true, withheldReason: "something_new" }),
		]} />);
		expect(screen.getByText(/系统升级之前/)).toBeInTheDocument();
		expect(screen.getByText(/现在无权查看/)).toBeInTheDocument();
	});
});

describe("why an automatic mode still asks (S1-P1-5)", () => {
	it("says so in one line on the card", () => {
		render(<AiToolApprovalCard approval={approval({ autoDeclineReason: "risk_requires_confirm_in_auto" })} busy={false} onDecide={vi.fn()} />);
		const line = document.querySelector("[data-auto-decline]")!;
		expect(line.getAttribute("data-auto-decline")).toBe("risk_requires_confirm_in_auto");
		expect(line.textContent).toMatch(/高风险.*自动模式只直接执行中低风险/);
	});

	it("uses the general sentence for a reason it does not know, and nothing in Confirm mode", () => {
		const { unmount } = render(<AiToolApprovalCard approval={approval({ autoDeclineReason: "future_reason" })} busy={false} onDecide={vi.fn()} />);
		expect(document.querySelector("[data-auto-decline]")!.textContent).toBe("自动模式没有直接执行这一步，需要你确认。");
		unmount();
		render(<AiToolApprovalCard approval={approval()} busy={false} onDecide={vi.fn()} />);
		expect(document.querySelector("[data-auto-decline]")).toBeNull();
	});
});

describe("a config change that touches a secret (S1-P1-1)", () => {
	const preview = (overrides: Partial<ConfigPreview> = {}): ConfigPreview => ({
		v: 1, status: "diff", path: "/etc/app/app.conf", protected: false, beforeSha256: "a".repeat(64), afterSha256: "b".repeat(64),
		diff: "--- a/etc/app/app.conf\n+++ b/etc/app/app.conf\n@@ -1,1 +1,1 @@\n-listen=80\n+listen=8080\n", truncated: false, added: 1, removed: 1, notice: null,
		...overrides,
	});

	it("warns beside the masked diff, with the lines, when a secret line changes", () => {
		render(<AiConfigDiff preview={preview({ secretChange: { modified: 2, lines: [12, 40], added: 1 } })} />);
		expect(screen.getByText("这次修改会改动含密钥的行")).toBeInTheDocument();
		const notice = document.querySelector("[data-secret-change]")!;
		expect(notice.getAttribute("data-secret-change")).toBe("3");
		expect(notice.textContent).toMatch(/有 2 行含密钥的内容会被修改或删除（第 12.*40 行）/);
		expect(notice.textContent).toMatch(/1 行新的含密钥内容/);
	});

	it("says nothing about secrets when none is touched", () => {
		render(<AiConfigDiff preview={preview()} />);
		expect(document.querySelector("[data-secret-change]")).toBeNull();
	});

	it("shows a patch as its replacements, even for a file that is never read", () => {
		render(<AiConfigDiff preview={preview({
			status: "protected", protected: true, beforeSha256: null, afterSha256: "", mode: "patch", notice: "protected_not_read",
			diff: "--- a/srv/app/.env\n+++ b/srv/app/.env\n@@ edit 1/1 @@\n-PORT=80\n+PORT=8080\n",
		})} />);
		expect(screen.getByText("局部修改")).toBeInTheDocument();
		expect(document.querySelectorAll('[data-diff-line="add"]')).toHaveLength(1);
		expect(screen.getByText(/只列出被替换的片段/)).toBeInTheDocument();
	});

	it("points out a file that would lose most of its lines", () => {
		render(<AiConfigDiff preview={preview({ beforeLines: 200, afterLines: 60 })} />);
		expect(screen.getByText(/从 200 行减少到 60 行/)).toBeInTheDocument();
	});
});

describe("the transcript (S1-P1-6 and polish)", () => {
	it("says that the model is writing once its tools are done", () => {
		render(<AiMessageList {...listProps} streaming streamWriting messages={[]}
			streamSteps={[{ toolCallId: "t1", name: "View server status", actionType: "get_status", state: "succeeded" }]} />);
		expect(document.querySelector("[data-stream-writing]")!.textContent).toBe("正在撰写回答…");
	});

	it("shows what an executed command was and how it ended, above the raw result", () => {
		const action: HostedAction = {
			id: "act-1", conversationId: "c1", messageId: "m", toolCallId: "t1", serverId: "srv-1", actionType: "execute_command", actionName: "Execute command",
			params: JSON.stringify({ serverId: "srv-1", command: "systemctl restart nginx" }), status: "FAILED", riskLevel: "high", autoApproved: false,
			result: JSON.stringify({ command: "systemctl restart nginx", exitCode: 1, stdout: "", stderr: "Job for nginx.service failed." }),
			errorMessage: null, createdAt: "", approvedAt: null, executedAt: null, completedAt: null, server: { id: "srv-1", name: "web-1", host: "10.0.0.1" },
		};
		render(<AiMessageList {...listProps} messages={[message({ id: "m", hostedActions: [action] })]} />);
		const summary = document.querySelector("[data-action-summary]") as HTMLElement;
		expect(within(summary).getByText("systemctl restart nginx")).toBeInTheDocument();
		expect(within(summary).getByText("Job for nginx.service failed.")).toBeInTheDocument();
		expect(summary.textContent).toMatch(/退出码 1/);
		// The stored result is still there, collapsed.
		expect(screen.getByText("查看执行结果")).toBeInTheDocument();
	});

	it("keeps the pending-approvals tray under the transcript, within 45% of the chat column, scrolling inside itself", () => {
		render(<AiMessageList {...listProps} messages={[]} pendingApprovals={[approval(), approval({ actionId: "act-2", toolCallId: "tc-2" })]} />);
		const bar = document.querySelector("[data-pending-approvals]")!;
		expect(bar.className).toContain("max-h-[45%]");
		// Not inside the transcript's scroll viewport: the cards never cover what they are about.
		expect(bar.closest("[data-ai-scroll]")).toBeNull();
		expect(bar.querySelector(".overflow-y-auto")).not.toBeNull();
		expect(bar.querySelectorAll("[data-approval-card]")).toHaveLength(2);
	});
});
