import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { copyText } from "@/lib/ui/clipboard";
import { WebDavSetupPanel } from "../webdav-setup-panel";

vi.mock("@/lib/ui/clipboard", () => ({ copyText: vi.fn(async () => true) }));
afterEach(() => { vi.unstubAllGlobals(); });

const nodes = [
  { id: "remote", name: "Archive", driver: "WEBDAV" },
  { id: "agent", name: "Photos", driver: "AGENT" },
];
const config = { origin: "https://hub.example.com", originSource: "configured", canManageTokens: false } as const;

it.each([
  ["zh", "第一步：选择要挂载的存储节点", /读写权限还受文件 Agent 的共享设置限制/],
  ["en", "1. Choose the storage node to mount", /file Agent’s share settings/],
] as const)("guides mounting a WebDAV or Agent node in %s", (locale, label, shareHint) => {
  renderWithI18n(<WebDavSetupPanel {...config} nodes={nodes} />, { locale });
  const select = screen.getByRole("combobox", { name: label });
  expect(screen.getByText(/Archive \(WebDAV/)).toBeInTheDocument();
  expect(screen.queryByText(/LOCAL\/SFTP/)).toBeNull();
  expect(screen.queryByText(shareHint)).toBeNull();
  fireEvent.change(select, { target: { value: "agent" } });
  expect(screen.getByText(shareHint)).toBeVisible();
});

it("describes an empty list in terms of available nodes", () => {
  renderWithI18n(<WebDavSetupPanel {...config} nodes={[]} />);
  expect(screen.getByText("当前没有可挂载的存储节点。")).toBeVisible();
});

it("cancels a pending probe on a node switch and keeps the new node's address and result", async () => {
  let finishFirst!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finishFirst = resolve; });
  const request = vi.fn<typeof fetch>()
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(new Response(null, { status: 204, headers: { DAV: "1" } }));
  vi.stubGlobal("fetch", request);
  renderWithI18n(<WebDavSetupPanel {...config} nodes={nodes} />);

  const probe = screen.getByRole("button", { name: "测试连接" });
  fireEvent.click(probe);
  const [url, options] = request.mock.calls[0]!;
  expect(url).toBe("https://hub.example.com/api/webdav/remote/");
  expect(options?.signal?.aborted).toBe(false);
  expect(probe).toBeDisabled();

  fireEvent.change(screen.getByRole("combobox"), { target: { value: "agent" } });
  expect(options?.signal?.aborted).toBe(true);
  expect(probe).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "复制" }));
  expect(await screen.findByText("已复制")).toBeVisible();
  const newUrl = "https://hub.example.com/api/webdav/agent/";
  expect(copyText).toHaveBeenCalledWith(newUrl);
  fireEvent.click(probe);
  expect(request).toHaveBeenLastCalledWith(newUrl, expect.objectContaining({ method: "OPTIONS" }));
  expect(await screen.findByText(/地址可用/)).toBeVisible();

  // The transport can finish even after its signal was aborted.
  await act(async () => { finishFirst(new Response(null, { status: 502 })); });
  expect(screen.getByText(/地址可用/)).toBeVisible();
  expect(screen.getByText("已复制")).toBeVisible();
  expect(screen.getByText(newUrl)).toBeVisible();
});
