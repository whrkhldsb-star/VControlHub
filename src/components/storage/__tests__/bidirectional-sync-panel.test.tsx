import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { BidirectionalSyncPanel } from "../bidirectional-sync-panel";

const servers = [
	{ id: "server-a", name: "Source", host: "10.0.0.1" },
	{ id: "server-b", name: "Target", host: "10.0.0.2" },
];

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("BidirectionalSyncPanel", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", vi.fn());
		document.cookie = "csrf_token=test-token";
	});

	it.each([true, false])("explains zero available servers for canManage=%s and still lists jobs", async (canManage) => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [{ id: "existing", name: "Existing job", status: "READY", sourceServer: servers[0], targetServer: servers[1] }] }));
		renderWithI18n(<BidirectionalSyncPanel canManage={canManage} servers={[]} />);
		expect(await screen.findByText("Existing job")).toBeVisible();
		expect(screen.getByText(canManage ? "请先添加至少一台服务器节点。" : /你可以查看任务和报告/)).toBeVisible();
		if (!canManage) expect(screen.queryByText(/请先添加/)).not.toBeInTheDocument();
		expect(screen.queryByPlaceholderText(/.+/)).not.toBeInTheDocument();
		expect(screen.queryAllByRole("combobox")).toHaveLength(canManage ? 1 : 0);
	});

	it("loads the job list once on mount", async () => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [] }));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

		expect(await screen.findByText("暂无同步任务")).toBeVisible();
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
		expect(globalThis.fetch).toHaveBeenCalledWith(
			"/api/sync-jobs",
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("creates through the unified API client and refreshes the list", async () => {
		vi.mocked(globalThis.fetch)
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }))
			.mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
		await screen.findByText("暂无同步任务");

		fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
		await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));

		const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
		expect(createInit).toEqual(expect.objectContaining({ method: "POST" }));
		const headers = createInit?.headers as Headers;
		expect(headers.get("x-csrf-token")).toBe("test-token");
		expect(JSON.parse(String(createInit?.body))).toMatchObject({
			sourceServerId: "server-a",
			targetServerId: "server-b",
			syncType: "BIDIRECTIONAL",
		});
	});

	// S3-P0-1: the box is off by default and the job is sent exactly as shown.
	it("creates a one-way mirror that keeps the target's extra files unless deletion is ticked", async () => {
		vi.mocked(globalThis.fetch)
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }))
			.mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
		await screen.findByText("暂无同步任务");

		fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: "MIRROR" } });
		expect(screen.getByText("从 Source (10.0.0.1):/data/share 复制到 Target (10.0.0.2):/data/share")).toBeVisible();
		expect(screen.queryByText(/精确镜像/)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
		await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
		expect(JSON.parse(String(createInit?.body))).toMatchObject({ syncType: "MIRROR", deleteOrphans: false });
	});

	it("warns about a deleting mirror and creates it only after confirming the named target", async () => {
		vi.mocked(globalThis.fetch)
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }))
			.mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
			.mockResolvedValueOnce(jsonResponse({ jobs: [] }));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
		await screen.findByText("暂无同步任务");

		fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: "MIRROR" } });
		fireEvent.click(screen.getByRole("checkbox", { name: /删除目标端多余文件/ }));
		expect(screen.getByText(/^精确镜像/)).toBeVisible();
		expect(screen.getByRole("alert")).toHaveTextContent("Target (10.0.0.2):/data/share");

		fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
		expect(await screen.findByTestId("sync-delete-target")).toHaveTextContent("Target (10.0.0.2):/data/share");
		// Nothing is sent until the operator confirms.
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: "创建并允许删除" }));
		await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
		const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
		expect(JSON.parse(String(createInit?.body))).toMatchObject({ syncType: "MIRROR", deleteOrphans: true });
	});

	it("asks before running a job that deletes on its target", async () => {
		const job = {
			id: "job-9", name: "exact", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: true,
			sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: null,
			sourceServer: servers[0], targetServer: servers[1],
		};
		vi.mocked(globalThis.fetch)
			.mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
			.mockResolvedValueOnce(jsonResponse({ success: true }, 202))
			.mockResolvedValueOnce(jsonResponse({ jobs: [job] }));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

		fireEvent.click(await screen.findByRole("button", { name: "立即同步" }));
		expect(await screen.findByTestId("sync-delete-target")).toHaveTextContent("Target (10.0.0.2):/data/b");
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: "同步并删除多余文件" }));
		await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
		expect(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]).toBe("/api/sync-jobs/job-9/run");
	});

	it("shows why a run failed instead of only its counters", async () => {
		const job = {
			id: "job-1",
			name: "两地同步",
			syncType: "BIDIRECTIONAL",
			status: "ERROR",
			schedule: null,
			deleteOrphans: false,
			lastSyncAt: "2026-08-27T00:00:00.000Z",
			lastSyncResult: "Partial: forward completed (3 files, 1 MB, 4s); reverse failed: disk full",
			sourceServer: { id: "server-a", name: "Source", host: "10.0.0.1" },
			targetServer: { id: "server-b", name: "Target", host: "10.0.0.2" },
		};
		vi.mocked(globalThis.fetch)
			.mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
			.mockResolvedValueOnce(
				jsonResponse({
					report: {
						summary: {
							mode: "bidirectional",
							transferredFiles: 3,
							durationSec: 4,
							// The reason lives here — the panel used to drop it.
							notes: ["reverse leg failed: disk full", "the forward leg is already applied"],
							legs: [],
						},
						conflictHints: [],
						history: [],
					},
				}),
			);
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

		fireEvent.click(await screen.findByRole("button", { name: "报告" }));

		expect(await screen.findByText("reverse leg failed: disk full")).toBeVisible();
	});

	it("uses the shared notice for API errors", async () => {
		vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ error: "同步服务不可用" }, 503));
		renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

		expect(await screen.findByRole("alert")).toHaveTextContent("同步服务不可用");
	});
});
