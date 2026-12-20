import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { TemplateListClient } from "../template-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { isTouchTarget } from "@/test/ui-assertions";

const loadTargets = vi.hoisted(() => vi.fn());
vi.mock("@/app/servers/inventory-actions", () => ({ loadServerOperationTargets: loadTargets }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
// The form's unsaved-changes guard intercepts navigation through the router (the page's filters keep the rest).
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const baseTemplate = {
	id: "tmpl_1",
	name: "Docker Compose 更新",
	description: "部署服务",
	command: "cd {{project_dir}} && docker compose up -d",
	variables: ["project_dir"],
	tags: ["deploy"],
	isBuiltin: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	creator: { username: "admin", displayName: null },
};

function renderClient() {
	return render(
		<ToastProvider>
			<TemplateListClient
				header={{ title: "命令模板" }}
				templates={[baseTemplate]}
				canCreate={true}
				canDeploy={true}
				canReadDeployments={true}
			/>
		</ToastProvider>,
	);
}

describe("TemplateListClient", () => {
	beforeEach(() => {
		window.history.replaceState({}, "", "/templates");
		vi.restoreAllMocks();
		loadTargets.mockResolvedValue({
			enabledCount: 1, total: 1, page: 1, pageSize: 20,
			rows: [{ id: "srv_1", name: "生产 VPS", host: "example.test", available: true, reason: null }],
		});
		vi.mocked(api.get).mockReset();
		vi.mocked(api.post).mockReset();
		vi.mocked(api.patch).mockReset();
		vi.mocked(api.delete).mockReset();
	});

	it("uses an in-app confirmation before deleting a template", async () => {
		const user = userEvent.setup();
		const nativeConfirm = vi.spyOn(window, "confirm");
		vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

		renderClient();

		await user.click(screen.getByRole("button", { name: "删除" }));

		expect(nativeConfirm).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: "删除命令模板" })).toHaveTextContent("Docker Compose 更新");
		expect(api.delete).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "取消" }));
		expect(screen.queryByRole("dialog", { name: "删除命令模板" })).not.toBeInTheDocument();
		expect(api.delete).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "删除" }));
		await user.click(screen.getByRole("button", { name: "确认删除" }));

		await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/command-templates?id=tmpl_1"));
	});

	it("shows an API error toast and keeps the template visible when deletion fails", async () => {
		const user = userEvent.setup();
		vi.mocked(api.delete).mockRejectedValueOnce(new Error("无权删除模板"));

		renderClient();

		await user.click(screen.getByRole("button", { name: "删除" }));
		await user.click(screen.getByRole("button", { name: "确认删除" }));

		await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/command-templates?id=tmpl_1"));
		// In the dialog that asked, which stays open.
		const dialog = screen.getByRole("dialog", { name: "删除命令模板" });
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("无权删除模板");
		expect(screen.getAllByText("无权删除模板")).toHaveLength(1);
		expect(screen.getAllByText("Docker Compose 更新").length).toBeGreaterThan(0);
	});

	it("does not call a deletion failed because the list could not be read again afterwards", async () => {
		// The list was read again inside the same try: with the template gone and that request unanswered, the
		// toast said "删除失败" and the card stayed.
		const user = userEvent.setup();
		vi.mocked(api.delete).mockResolvedValueOnce(undefined);
		vi.mocked(api.get).mockRejectedValueOnce(new Error("连接已断开"));
		renderClient();
		await user.click(screen.getByRole("button", { name: "删除" }));
		await user.click(screen.getByRole("button", { name: "确认删除" }));

		expect(await screen.findByText("模板已删除")).toBeInTheDocument();
		expect(screen.queryByText("删除失败")).not.toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("heading", { name: "Docker Compose 更新" })).not.toBeInTheDocument());
		expect(await screen.findByText("连接已断开")).toBeInTheDocument();
	});

	it("says that no template carries the tag, with the way out, instead of that there are none", async () => {
		// A bookmark or a link with a tag that no template has any more: "暂无命令模板" above nothing, with the
		// templates one click away and no chip selected to say why.
		const user = userEvent.setup();
		window.history.replaceState({}, "", "/templates?tag=retired");
		renderClient();
		expect(await screen.findByText("没有带 #retired 标签的模板")).toBeInTheDocument();
		expect(screen.queryByText("暂无命令模板")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "清除筛选" }));
		expect(await screen.findByRole("heading", { name: "Docker Compose 更新" })).toBeInTheDocument();
	});

	it("says why a deployment cannot be sent when there is no server to send it to", async () => {
		const user = userEvent.setup();
		loadTargets.mockResolvedValueOnce({ enabledCount: 0, rows: [], page: 1, pageSize: 20, total: 0 });
		render(
			<ToastProvider>
				<TemplateListClient templates={[baseTemplate]} canCreate={false} canDeploy />
			</ToastProvider>,
		);
		await user.click(screen.getByRole("button", { name: "一键下发" }));
		// A disabled button over an empty row of targets said nothing.
		expect(await screen.findByText("没有可下发的已启用服务器")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "提交部署" })).toBeDisabled();
	});

	it("requires all template variables before submitting a deployment", async () => {
		const user = userEvent.setup();

		renderClient();

		await user.click(screen.getByRole("button", { name: "一键下发" }));
		expect(screen.getByLabelText("变量 project_dir")).toBeInTheDocument();
		await user.click(await screen.findByRole("checkbox", { name: /生产 VPS/ }));
		await user.click(screen.getByRole("button", { name: "提交部署" }));

		expect(await screen.findByText("请填写变量 project_dir 后再提交部署")).toBeInTheDocument();
		expect(api.post).not.toHaveBeenCalled();
	});

	it.each(["FAILED", "CANCELLED", "REJECTED"])("keeps the draft and renews the key after a %s receipt", async status => {
		const user = userEvent.setup();
		vi.mocked(api.post).mockRejectedValueOnce(new Error("部署服务不可用"));

		renderClient();

		await user.click(screen.getByRole("button", { name: "一键下发" }));
		await user.type(screen.getByLabelText("变量 project_dir"), "/srv/app");
		await user.click(await screen.findByRole("checkbox", { name: /生产 VPS/ }));
		await user.click(screen.getByRole("button", { name: "提交部署" }));

		expect(await screen.findByText("部署服务不可用")).toBeInTheDocument();
		expect(screen.getByLabelText("变量 project_dir")).toHaveValue("/srv/app");
		expect(screen.getByRole("checkbox", { name: /生产 VPS/ })).toBeChecked();
		await waitFor(() => expect(screen.getByRole("button", { name: "提交部署" })).toBeEnabled());
		const key = () => vi.mocked(api.post).mock.calls.at(-1)?.[2]?.headers;
		const first = key();
		vi.mocked(api.post).mockResolvedValueOnce({ deployment: { status } });
		await user.click(screen.getByRole("button", { name: "提交部署" }));
		expect(key()).toEqual(first);
		expect(screen.getByLabelText("变量 project_dir")).toHaveValue("/srv/app");
		vi.mocked(api.post).mockResolvedValueOnce({ deployment: { status: "PENDING" } });
		await user.click(screen.getByRole("button", { name: "提交部署" }));
		expect(key()).not.toEqual(first);
	});

	it("creates command templates with visible labels instead of placeholder-only fields", async () => {
		const user = userEvent.setup();
		vi.mocked(api.post).mockResolvedValueOnce({ id: "tmpl_new" });
		vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

		renderClient();

		await user.click(screen.getByRole("button", { name: "创建模板" }));
		await user.type(screen.getByLabelText("模板名称"), "重启 Web 服务");
		await user.type(screen.getByLabelText("描述"), "滚动重启");
		await user.type(screen.getByLabelText("命令内容"), "systemctl restart nginx");
		await user.type(screen.getByLabelText("回滚命令（可选）"), "systemctl restart nginx-old");
		await user.type(screen.getByLabelText("标签（逗号分隔）"), "ops, nginx");
		await user.click(screen.getByRole("button", { name: "创建模板" }));

		await waitFor(() =>
			expect(api.post).toHaveBeenCalledWith(
				"/api/command-templates",
				{
					name: "重启 Web 服务",
					description: "滚动重启",
					command: "systemctl restart nginx",
					rollbackCommand: "systemctl restart nginx-old",
					tags: ["ops", "nginx"],
				},
			),
		);
		// Said, and the form folds away: it used to close without a word.
		expect(await screen.findByText("模板已创建")).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByLabelText("模板名称")).not.toBeInTheDocument());
	});

	// A template could not be changed once created: fixing its command meant deleting it and writing it again.
	it("opens a template in the form with its values and saves the changes to it", async () => {
		const user = userEvent.setup();
		vi.mocked(api.patch).mockResolvedValueOnce({ template: { id: "tmpl_1" } });
		vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

		renderClient();

		await user.click(screen.getByRole("button", { name: "编辑" }));
		expect(screen.getByRole("heading", { name: "编辑命令模板：Docker Compose 更新" })).toBeInTheDocument();
		expect(screen.getByLabelText("模板名称")).toHaveValue("Docker Compose 更新");
		expect(screen.getByLabelText("命令内容")).toHaveValue("cd {{project_dir}} && docker compose up -d");
		expect(screen.getByLabelText("标签（逗号分隔）")).toHaveValue("deploy");
		expect(screen.getByRole("button", { name: "编辑" })).toBeDisabled();

		await user.clear(screen.getByLabelText("描述"));
		await user.type(screen.getByLabelText("标签（逗号分隔）"), ", docker");
		await user.click(screen.getByRole("button", { name: "保存修改" }));

		// What changed: the emptied description (sent as "", which clears it) and the tags.
		await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/command-templates", {
			id: "tmpl_1",
			description: "",
			tags: ["deploy", "docker"],
		}));
		expect(await screen.findByText("已保存对“Docker Compose 更新”的修改")).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByLabelText("模板名称")).not.toBeInTheDocument());
	});

	it("submits template launches through deployment runs", async () => {
		const user = userEvent.setup();
		vi.mocked(api.post).mockResolvedValueOnce({ id: "deploy_1" });

		renderClient();

		await user.click(screen.getByRole("button", { name: "一键下发" }));
		await user.type(screen.getByLabelText("变量 project_dir"), "/srv/app");
		await user.click(await screen.findByRole("checkbox", { name: /生产 VPS/ }));
		await user.click(screen.getByRole("button", { name: "提交部署" }));

		await waitFor(() =>
			expect(api.post).toHaveBeenCalledWith(
				"/api/deployments",
				{
					templateId: "tmpl_1",
					serverIds: ["srv_1"],
					variables: { project_dir: "/srv/app" },
					reason: "从模板中心下发：Docker Compose 更新",
				},
				{ headers: { "Idempotency-Key": expect.any(String) } },
			),
		);
		const said = (await screen.findByText("部署已提交，可在部署记录中查看进度")).closest('[role="status"]') as HTMLElement;
		// The link goes to the deployment records, and says so: it was labelled "前往审批中心".
		expect(within(said).getByRole("link", { name: "查看部署记录" })).toHaveAttribute("href", "/deployments");
		// Sent: the panel folds away, so that a second press does not send it again.
		await waitFor(() => expect(screen.queryByRole("button", { name: "提交部署" })).not.toBeInTheDocument());
		expect(screen.getByRole("button", { name: "一键下发" })).toBeInTheDocument();
	});

	describe("touch targets (TR-022 R19 mobile)", () => {
		function mockHeightsBySelector(measurements: Record<string, number>) {
			// jsdom reports getBoundingClientRect as 0x0. Control heights come from
			// design tokens (--control-height is 44px on touch screens), so report the
			// requested height for elements that are touch targets by construction.
			const height = Math.max(...Object.values(measurements));
			const original = Element.prototype.getBoundingClientRect;
			Element.prototype.getBoundingClientRect = function () {
				if (isTouchTarget(this)) {
					return { x: 0, y: 0, top: 0, left: 0, right: height, bottom: height, width: height, height, toJSON: () => ({}) } as DOMRect;
				}
				return original.call(this);
			};
			return () => {
				Element.prototype.getBoundingClientRect = original;
			};
		}

		it("renders the card delete button with at least 44px height/width", () => {
			const restore = mockHeightsBySelector({ "min-h-11": 44 });
			try {
				renderClient();
				const btn = screen.getByRole("button", { name: "删除" });
				const rect = btn.getBoundingClientRect();
				expect(rect.height).toBeGreaterThanOrEqual(44);
				expect(rect.width).toBeGreaterThanOrEqual(44);
			} finally {
				restore();
			}
		});

		it("renders the + 创建模板 trigger with at least 44px height", () => {
			const restore = mockHeightsBySelector({ "min-h-11": 44 });
			try {
				renderClient();
				const btn = screen.getByRole("button", { name: "创建模板" });
				expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
			} finally {
				restore();
			}
		});

		it("renders the deploy panel primary/cancel buttons with at least 44px height", async () => {
			const restore = mockHeightsBySelector({ "min-h-11": 44 });
			try {
				const actor = userEvent.setup();
				renderClient();
				await actor.click(screen.getByRole("button", { name: "一键下发" }));
				expect(screen.getByRole("button", { name: "提交部署" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
				expect(screen.getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
			} finally {
				restore();
			}
		});

		it("renders the create-template form primary/cancel buttons with at least 44px height", async () => {
			const restore = mockHeightsBySelector({ "min-h-11": 44 });
			try {
				const actor = userEvent.setup();
				renderClient();
				await actor.click(screen.getByRole("button", { name: "创建模板" }));
				expect(screen.getByRole("button", { name: "创建模板" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
				expect(screen.getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
			} finally {
				restore();
			}
		});

		it("renders the delete-confirm dialog buttons with at least 44px height", async () => {
			const restore = mockHeightsBySelector({ "min-h-11": 44 });
			try {
				const actor = userEvent.setup();
				renderClient();
				await actor.click(screen.getByRole("button", { name: "删除" }));
				const dialog = await screen.findByRole("dialog", { name: "删除命令模板" });
				expect(within(dialog).getByRole("button", { name: "确认删除" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
				expect(within(dialog).getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
			} finally {
				restore();
			}
		});
	});
});
