import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { MediaImageUploadPanel } from "../media-image-upload-panel";

vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/media",
	useSearchParams: () => new URLSearchParams(),
}));

describe("MediaImageUploadPanel", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("loads storage nodes and uploads multiple image files with progress", async () => {
		const user = userEvent.setup();
		vi.spyOn(api, "get").mockImplementation(async (url) => {
			if (url === "/api/storage/nodes?operation=write") {
				return {
					nodes: [
						{ id: "node_1", name: "本机图片", driver: "LOCAL" },
					],
				};
			}
			throw new Error(`unexpected request: ${url}`);
		});
		vi.spyOn(api, "post").mockResolvedValue({ publicUrl: "/api/images/img_1/file" });

		render(<MediaImageUploadPanel />);

		expect(screen.queryByLabelText("上传到存储目录（可改）")).toBeNull();
		expect(screen.getByText(/图片仅保存到图床/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "加载存储节点" }));
		expect(await screen.findByRole("option", { name: "本机图片 · 本机存储" })).toBeInTheDocument();
		expect(screen.getByRole("combobox")).toHaveValue("");
		await user.selectOptions(screen.getByRole("combobox"), "node_1");
		const directory = screen.getByLabelText("上传到存储目录（可改）");
		await user.clear(directory);
		await user.type(directory, "相册资料");
		expect(screen.queryByText(/图片仅保存到图床/)).toBeNull();

		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: {
				files: [
					new File(["one"], "one.png", { type: "image/png" }),
					new File(["two"], "two.jpg", { type: "image/jpeg" }),
				],
			},
		});

		expect(await screen.findByRole("status", { name: "媒体图片上传进度" })).toBeInTheDocument();
		await waitFor(() => expect(screen.getByText(/上传完成：成功 2 张/)).toBeInTheDocument());
		expect(api.post).toHaveBeenCalledWith("/api/images/upload", expect.any(FormData));
		const data = vi.mocked(api.post).mock.calls[0]?.[1] as FormData;
		expect(data.get("storageNodeId")).toBe("node_1");
		expect(data.get("relativePath")).toBe("相册资料");
		await user.selectOptions(screen.getByRole("combobox"), "");
		expect(screen.queryByLabelText("上传到存储目录（可改）")).toBeNull();
	});

	it("skips non-image files instead of pretending they uploaded", async () => {
		vi.spyOn(api, "post").mockResolvedValue({});
		render(<MediaImageUploadPanel />);
		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File(["txt"], "note.txt", { type: "text/plain" })] },
		});

		expect(await screen.findByRole("alert")).toHaveTextContent("上传失败：1/1 张未上传");
		expect(screen.getByText(/note\.txt/)).toHaveTextContent("不是图片文件");
		expect(api.post).not.toHaveBeenCalledWith("/api/images/upload", expect.anything());
	});

	it("routes files ≥ 5 MB through the chunked uploader and shows the chunked badge + progress", async () => {
		// 6 MB file → forced chunked path.
		const big = new File([new Uint8Array(6 * 1024 * 1024)], "big.png", { type: "image/png" });

		const session = {
			id: "sess_panel", filename: big.name, mimeType: big.type,
			totalSize: big.size, chunkSize: 5 * 1024 * 1024, totalChunks: 2,
			storageNodeId: null, relativePath: null, receivedChunks: [] as number[], status: "PENDING",
		};
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), location.origin);
			if (url.pathname === "/api/images/upload/init" && init?.method === "POST") {
				return Response.json({ session });
			}
			if (url.pathname === "/api/images/upload/sess_panel/chunk" && init?.method === "PUT") {
				const index = Number(url.searchParams.get("index"));
				session.receivedChunks.push(index);
				return Response.json({ session: { ...session, status: "UPLOADING" } });
			}
			if (url.pathname === "/api/images/upload/sess_panel/complete" && init?.method === "POST") {
				return Response.json({
					session: { ...session, status: "COMPLETED", resultImageId: "img_42" },
					image: { id: "img_42", publicUrl: "/api/images/img_42/file" },
				});
			}
			throw new Error(`unexpected fetch: ${init?.method} ${url}`);
		});
		vi.stubGlobal("fetch", fetchMock);

		render(<MediaImageUploadPanel />);
		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, { target: { files: [big] } });

		// The size-hint copy should be visible immediately.
		expect(screen.getByText(/≥ 5 MB 文件自动启用分片/)).toBeInTheDocument();

		// Wait for completion summary.
		expect(await screen.findByText(/上传完成：成功 1 张/)).toBeInTheDocument();

		// The chunked badge should have rendered at some point.
		expect(screen.getAllByText("分片").length).toBeGreaterThan(0);

		expect(fetchMock).toHaveBeenCalledWith("/api/images/upload/init", expect.objectContaining({ method: "POST" }));
		expect(session.receivedChunks.sort()).toEqual([0, 1]);
		expect(fetchMock).toHaveBeenLastCalledWith("/api/images/upload/sess_panel/complete", expect.objectContaining({ method: "POST" }));
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});
});
