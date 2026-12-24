import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, fireEvent, act } from "@testing-library/react";

import { SshFileManager } from "../ssh-file-manager";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const { mocks } = vi.hoisted(() => ({
	mocks: {
		post: vi.fn(),
		delete: vi.fn(),
	},
}));

vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post, delete: mocks.delete } }));
vi.mock("@/lib/http/csrf-token", () => ({ getCsrfTokenFromCookie: () => "csrf-token-from-cookie" }));

const fileEntries = [
	{ name: "report.txt", isDirectory: false, isFile: true, isSymlink: false, size: 1024, modifyTime: 1700000000 },
	{ name: "docs", isDirectory: true, isFile: false, isSymlink: false, size: 0, modifyTime: 1700000000 },
	{ name: "link.conf", isDirectory: false, isFile: true, isSymlink: true, size: 256, modifyTime: 1700000000 },
];

describe("SshFileManager", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.post.mockImplementation(async (url: string) => {
			if (url.includes("/sftp/list")) {
				return { path: "/root", entries: fileEntries };
			}
			return {};
		});
	});

	it("loads and displays the remote file listing on first visible", async () => {
		render(<SshFileManager serverId="srv1" visible={true} />);

		expect(mocks.post).toHaveBeenCalledWith(
			expect.stringContaining("/api/servers/srv1/sftp/list"),
			expect.any(Object),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		await waitFor(() => {
			expect(screen.getByText("report.txt")).toBeInTheDocument();
			expect(screen.getByText("docs")).toBeInTheDocument();
			expect(screen.getByText("link.conf")).toBeInTheDocument();
		});
		const reportRow = document.querySelector('[data-ssh-file-entry="report.txt"]');
		expect(reportRow).toBeInTheDocument();
		expect(reportRow).toHaveTextContent("1.0 KB");
		expect(reportRow?.querySelector('[title="report.txt"]')).toBeInTheDocument();
	});

	it("keeps remote write controls disabled until the initial directory is ready", async () => {
		let resolveList!: (value: { path: string; entries: typeof fileEntries }) => void;
		mocks.post.mockImplementation(
			() => new Promise((resolve) => { resolveList = resolve; }),
		);
		render(<SshFileManager serverId="srv1" visible={true} />);

		expect(screen.getByRole("button", { name: "上传" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "新建文件夹" })).toBeDisabled();

		await act(async () => {
			resolveList({ path: "/root", entries: fileEntries });
		});
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "上传" })).toBeEnabled();
			expect(screen.getByRole("button", { name: "新建文件夹" })).toBeEnabled();
		});
	});

	it("does not render when visible is false", () => {
		const { container } = render(<SshFileManager serverId="srv1" visible={false} />);
		// The i18n test wrapper mounts a ToastProvider viewport div; the manager
		// itself must not render any panel or trigger any fetch.
		expect(container.querySelector('[data-testid="ssh-file-manager-srv1"]')).toBeNull();
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("shows file icons based on entry type", async () => {
		render(<SshFileManager serverId="srv1" visible={true} />);
		await waitFor(() => screen.getByText("report.txt"));
		expect(document.querySelector('[data-ssh-file-kind="directory"] svg')).toBeInTheDocument();
		expect(document.querySelector('[data-ssh-file-kind="file"] svg')).toBeInTheDocument();
		expect(document.querySelector('[data-ssh-file-kind="symlink"] svg')).toBeInTheDocument();
	});

	it("downloads a file via window.open when the download button is clicked", async () => {
		const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
		render(<SshFileManager serverId="srv1" visible={true} />);
		await waitFor(() => screen.getByText("report.txt"));

		// Two file entries (report.txt, link.conf) each render a download button
		const downloadBtns = screen.getAllByRole("button", { name: "下载" });
		await act(async () => {
			fireEvent.click(downloadBtns[0]!);
		});

		expect(openSpy).toHaveBeenCalledWith(
			expect.stringContaining("/api/servers/srv1/sftp/download"),
			"_blank",
		);
		openSpy.mockRestore();
	});

	it("uploads files via XMLHttpRequest when the file input changes", async () => {
		const xhrInstances: MockXHR[] = [];
		class MockXHR {
			upload = { onprogress: null as ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null };
			status = 0;
			response = "";
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			open = vi.fn();
			setRequestHeader = vi.fn();
			send = vi.fn(function (this: MockXHR) {
				queueMicrotask(() => {
					this.status = 200;
					this.onload?.();
				});
			});
			constructor() { xhrInstances.push(this); }
		}
		vi.stubGlobal("XMLHttpRequest", MockXHR);

		render(<SshFileManager serverId="srv1" visible={true} />);
		await waitFor(() => screen.getByText("report.txt"));

		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File(["content"], "upload.txt", { type: "text/plain" });

		await act(async () => {
			fireEvent.change(input, { target: { files: [file] } });
		});

		await waitFor(() => {
			expect(xhrInstances.length).toBeGreaterThan(0);
		});
		expect(xhrInstances[0]!.open).toHaveBeenCalledWith("POST", expect.stringContaining("/sftp/upload"));
		// The upload route checks the CSRF token itself (the proxy does not run on it).
		expect(xhrInstances[0]!.setRequestHeader).toHaveBeenCalledWith("X-CSRF-Token", "csrf-token-from-cookie");
		expect(xhrInstances[0]!.send).toHaveBeenCalledTimes(1);

		vi.unstubAllGlobals();
	});

	it("shows the server's reason for a refused upload, not only its status", async () => {
		class MockXHR {
			upload = { onprogress: null };
			status = 0;
			responseText = "";
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			open = vi.fn();
			setRequestHeader = vi.fn();
			send = vi.fn(function (this: MockXHR) {
				queueMicrotask(() => {
					this.status = 403;
					this.responseText = JSON.stringify({ code: "FORBIDDEN", message: "Permission denied", error: "Permission denied" });
					this.onload?.();
				});
			});
		}
		vi.stubGlobal("XMLHttpRequest", MockXHR);

		render(<SshFileManager serverId="srv1" visible={true} />);
		await waitFor(() => screen.getByText("report.txt"));
		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		await act(async () => {
			fireEvent.change(input, { target: { files: [new File(["content"], "upload.txt", { type: "text/plain" })] } });
		});

		await waitFor(() => {
			expect(screen.getByText(/403.*Permission denied/)).toBeTruthy();
		});

		vi.unstubAllGlobals();
	});

	it("creates a new folder when the mkdir form is submitted", async () => {
		render(<SshFileManager serverId="srv1" visible={true} />);
		await waitFor(() => screen.getByText("report.txt"));

		// Open the mkdir input
		const newFolderBtn = screen.getByRole("button", { name: "新建文件夹" });
		await act(async () => {
			fireEvent.click(newFolderBtn);
		});

		const input = screen.getByPlaceholderText("文件夹名称…") as HTMLInputElement;
		await act(async () => {
			fireEvent.change(input, { target: { value: "newdir" } });
		});
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" });
		});

		await waitFor(() => {
			expect(mocks.post).toHaveBeenCalledWith(
				expect.stringContaining("/sftp/mkdir"),
				expect.objectContaining({ path: expect.any(String) }),
			);
		});
	});

	it("asks for a new folder once, however often Enter is pressed before the server answers", async () => {
		let answer!: () => void;
		mocks.post.mockImplementation(async (url: string) => {
			if (url.includes("/sftp/list")) return { path: "/root", entries: fileEntries };
			return new Promise((resolve) => { answer = () => resolve({}); });
		});
		render(<SshFileManager serverId="srv1" visible={true} />);
		await screen.findByText("report.txt");
		fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
		const input = screen.getByPlaceholderText("文件夹名称…");
		fireEvent.change(input, { target: { value: "newdir" } });
		fireEvent.keyDown(input, { key: "Enter" });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(mocks.post.mock.calls.filter(([url]) => String(url).includes("/sftp/mkdir"))).toHaveLength(1);
		await act(async () => answer());
		expect(screen.queryByPlaceholderText("文件夹名称…")).not.toBeInTheDocument();
	});

	it("deletes once and says in the dialog why it did not work", async () => {
		let refuse!: () => void;
		mocks.delete.mockImplementation(() => new Promise((_, reject) => { refuse = () => reject(new Error("权限不足")); }));
		render(<SshFileManager serverId="srv1" visible={true} />);
		fireEvent.click(await screen.findByText("report.txt"));
		fireEvent.click(document.querySelector('[data-ssh-file-entry="report.txt"]')!.querySelector('[aria-label*="删除"]')!);
		const confirm = await screen.findByRole("button", { name: "确认删除" });
		fireEvent.click(confirm);
		fireEvent.click(confirm);
		expect(mocks.delete).toHaveBeenCalledTimes(1);
		await act(async () => refuse());
		expect(await screen.findByRole("dialog")).toHaveTextContent("权限不足");
	});

	it("falls back to / when the account's start directory cannot be listed", async () => {
		mocks.post.mockImplementation(async (_url: string, body: { path?: string }) => {
			if (body.path === undefined) {
				throw new Error("Permission denied");
			}
			if (body.path === "/") {
				return { path: "/", entries: fileEntries };
			}
			return { path: body.path ?? "/", entries: [] };
		});

		render(<SshFileManager serverId="srv1" visible={true} />);

		await waitFor(() => {
			expect(screen.getByText("report.txt")).toBeInTheDocument();
		});

		const listBodies = mocks.post.mock.calls
			.filter((call) => String(call[0]).includes("/sftp/list"))
			.map(([, body]) => body.path);
		// First open lets the server choose the start directory, then retries /.
		expect(listBodies.slice(0, 2)).toEqual([undefined, "/"]);
		// Fallback succeeded — no sticky permission error banner.
		expect(screen.queryByText("Permission denied")).not.toBeInTheDocument();
	});
});
