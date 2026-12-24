import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { t } from "@/lib/i18n/translations";
import { CreateShareForm } from "../create-share-form";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));
vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({ locale: "zh", t: (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars) }),
}));

const postMock = vi.mocked(api.post);

describe("CreateShareForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    postMock.mockResolvedValue({ token: "public-token" });
  });

  it("submits the maximum download count for downloadable shares", async () => {
    const user = userEvent.setup();
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);

    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    await user.type(screen.getByLabelText("访问路径"), "docs/report.pdf");
    await user.selectOptions(screen.getByLabelText("分享类型"), "FILE");
    const field = screen.getByLabelText("最大下载次数（空=不限）");
    expect(field).toHaveValue("");
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "创建" }));
    expect(postMock).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "3");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0]?.[1]).toMatchObject({
      storageNodeId: "node_1",
      path: "docs/report.pdf",
      entryType: "FILE",
      permissionLevel: "download",
      maxDownloads: 3,
      // As in the file picker: a day, unless another life is chosen.
      expiresInHours: 24,
    });
  });

  it("removes download-only controls when switching to metadata-only mode", async () => {
    const user = userEvent.setup();
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);

    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    await user.type(screen.getByLabelText("最大下载次数（空=不限）"), "2");
    await user.type(screen.getByLabelText("访问密码（可选）"), "secret");
    await user.selectOptions(screen.getByLabelText("权限级别"), "preview");

    expect(screen.queryByLabelText("最大下载次数（空=不限）")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("访问密码（可选）")).not.toBeInTheDocument();
    expect(screen.getByText(/仅查看模式可在浏览器中查看图片、视频、音频、PDF 和文本文件/)).toBeInTheDocument();
  });

  it("keeps a path typed while the previous share was being created", async () => {
    // The success cleared every field, including the next path being typed.
    const user = userEvent.setup();
    let answer!: (value: unknown) => void;
    postMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);
    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    const path = screen.getByLabelText("访问路径");
    await user.type(path, "docs/first.pdf");
    await user.click(screen.getByRole("button", { name: "创建" }));
    await user.clear(path);
    await user.type(path, "docs/next.pdf");
    await act(async () => answer({ token: "public-token" }));
    expect(path).toHaveValue("docs/next.pdf");
  });
});

