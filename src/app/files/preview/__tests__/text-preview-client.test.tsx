import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, apiRequest } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { dialogOverlayClass } from "@/components/modal-shell";
import { TextPreviewClient } from "../text-preview-client";

// The editor asks before losing an unsaved draft, which needs the router (it navigates once the user agrees).
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() }, apiRequest: vi.fn() }));

describe("TextPreviewClient editable mode", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.put).mockReset();
    vi.mocked(apiRequest).mockReset();
  });

  it("requires diff review confirmation before saving edited file content", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({
      draft: {
        content: "alpha\nbeta\n", byteSize: 11,
        updatedAt: "2026-06-08T01:02:03.000Z", lastModifiedMs: 1780880523000,
      },
    });
    vi.mocked(api.put).mockResolvedValueOnce({
      success: true,
      file: {
        byteSize: 17,
        previousByteSize: 11,
        updatedAt: "2026-06-08T01:03:03.000Z",
        lastModifiedMs: 1780880583000,
      },
    });

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    expect(await screen.findByText("可在线编辑 · 保存前可确认差异")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("textbox", { name: "在线编辑文件内容" });
    fireEvent.change(editor, { target: { value: "alpha\ngamma\ndelta\n" } });

    await actor.click(screen.getByRole("button", { name: "预览并保存" }));

    const dialog = screen.getByRole("dialog", { name: "保存前差异预览" });
    expect(dialog.closest("[data-modal-overlay]")).toHaveClass(dialogOverlayClass());
    expect(dialog).toHaveTextContent("新增 1 行，删除 0 行，修改 1 行");
    expect(dialog).toHaveTextContent("L2 · 修改");
    expect(dialog).toHaveTextContent("- beta");
    expect(dialog).toHaveTextContent("+ gamma");
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.put).not.toHaveBeenCalled();

    await actor.click(screen.getByRole("button", { name: "确认保存" }));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/files/editable/file_1", {
      content: "alpha\ngamma\ndelta\n",
      expectedUpdatedAt: "2026-06-08T01:02:03.000Z",
      expectedLastModifiedMs: 1780880523000,
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("已保存 17 B");
    expect(screen.queryByRole("dialog", { name: "保存前差异预览" })).not.toBeInTheDocument();
  });

  it("asks before throwing an unsaved draft away: cancelling the edit, then leaving by a link", async () => {
    // The editor had no guard at all: Cancel, a link, Back or a reload discarded the draft silently.
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ draft: { content: "alpha\nbeta\n", byteSize: 11, updatedAt: "2026-06-08T01:02:03.000Z", lastModifiedMs: 1 } });
    render(<><a href="/files">返回文件</a><TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable /></>);
    await screen.findByText("可在线编辑 · 保存前可确认差异");

    // Nothing changed yet: no question.
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.click(screen.getByRole("link", { name: "返回文件" }));
    expect(screen.queryByRole("dialog", { name: "当前内容尚未保存" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), { target: { value: "alpha\nchanged\n" } });
    fireEvent.click(screen.getByRole("link", { name: "返回文件" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
    await actor.click(screen.getByRole("button", { name: "继续编辑" }));

    await actor.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("当前内容尚未保存");
  });

  it("surfaces stale draft conflicts without closing the editor", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce({
        draft: {
          content: "alpha\nbeta\n",
          byteSize: 11,
          updatedAt: "2026-06-08T01:02:03.000Z",
          lastModifiedMs: 1780880523000,
        },
      });
    vi.mocked(api.put).mockRejectedValueOnce(new Error("文件内容已在磁盘上发生变化，请重新加载后再保存"));

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), { target: { value: "alpha\nchanged\n" } });
    await actor.click(screen.getByRole("button", { name: "预览并保存" }));
    expect(screen.getByRole("dialog", { name: "保存前差异预览" })).toHaveTextContent("保存时会核对你打开后文件有没有被改过");

    await actor.click(screen.getByRole("button", { name: "确认保存" }));

    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("文件内容已在磁盘上发生变化，请重新加载后再保存");
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nchanged\n");
  });

  it("routes SFTP save through /api/storage/sftp-ops when driver is SFTP and exposes nodeId/relativePath", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        draft: {
          content: "alpha\nbeta\n",
          byteSize: 11,
          updatedAt: "2026-06-08T01:02:03.000Z",
          lastModifiedMs: 1780880523000,
        },
      })
      .mockResolvedValueOnce({ success: true, byteSize: 18 });

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=etc/app.conf"
        name="app.conf"
        fileEntryId="file_sftp_1"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="etc/app.conf"
      />,
    );

    expect(await screen.findByText("可在线编辑 · 保存前可确认差异")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith(
      "/api/storage/sftp-ops",
      { action: "read", nodeId: "node_1", path: "etc/app.conf" },
      { signal: expect.any(AbortSignal) },
    );
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), {
      target: { value: "alpha\ngamma\ndelta\n" },
    });
    await actor.click(screen.getByRole("button", { name: "预览并保存" }));
    expect(screen.getByRole("dialog", { name: "保存前差异预览" })).toBeInTheDocument();

    await actor.click(screen.getByRole("button", { name: "确认保存" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/storage/sftp-ops", {
        action: "write",
        nodeId: "node_1",
        path: "etc/app.conf",
        content: "alpha\ngamma\ndelta\n",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("已保存 18 B");
  });

  it("surfaces SFTP save errors without closing the editor", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        draft: {
          content: "alpha\nbeta\n",
          byteSize: 11,
          updatedAt: "2026-06-08T01:02:03.000Z",
          lastModifiedMs: 1780880523000,
        },
      })
      .mockRejectedValueOnce(new Error("远端 SFTP 写入失败: 磁盘空间不足"));

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=etc/app.conf"
        name="app.conf"
        fileEntryId="file_sftp_1"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="etc/app.conf"
      />,
    );

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), {
      target: { value: "alpha\nchanged\n" },
    });
    await actor.click(screen.getByRole("button", { name: "预览并保存" }));
    await actor.click(screen.getByRole("button", { name: "确认保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "远端 SFTP 写入失败: 磁盘空间不足",
    );
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveValue("alpha\nchanged\n");
  });

  it("opens the requested line after the text loads and jumps from there using the labelled controls", async () => {
    const actor = userEvent.setup();
    vi.mocked(apiRequest).mockResolvedValue(new Response("alpha\nbeta\ngamma\n"));

    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" initialLine={3} />);
    expect(await screen.findByText("搜索文本")).toBeVisible();
    expect(screen.getByText("跳转行号")).toBeVisible();
    // The jump waits for the highlighter, a module loaded on its own: its lines take the place of the plain ones.
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByText("gamma").parentElement);
    expect(document.querySelector('pre [aria-current="location"]')).toHaveTextContent("gamma");

    const searchInput = screen.getByRole("textbox", { name: "搜索文本" });
    const jumpInput = screen.getByRole("textbox", { name: "跳转行号" });
    expect(jumpInput).toHaveValue("3");
    await actor.clear(jumpInput);
    await actor.type(searchInput, "beta");
    await actor.type(jumpInput, "2");
    await actor.click(screen.getByRole("button", { name: "跳转" }));

    expect(searchInput).toHaveValue("beta");
    // The match is marked: the sanitizer used to strip every <mark>.
    await waitFor(() => expect(document.querySelector("pre mark")).toHaveTextContent("beta"));
    expect(document.querySelectorAll("pre mark")).toHaveLength(1);
    expect(document.querySelector('pre [aria-current="location"]')).toHaveTextContent("beta");
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });

  it("exposes a '保存并重载 <unit>' button when SFTP driver + serverId + reloadUnit are supplied", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({
      draft: {
        content: "user www-data;\n",
        byteSize: 15,
        updatedAt: "2026-06-15T01:00:00.000Z",
        lastModifiedMs: 1780999200000,
      },
    });

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=etc/nginx/nginx.conf"
        name="nginx.conf"
        fileEntryId="file_nginx"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="etc/nginx/nginx.conf"
        serverId="srv_1"
        reloadUnit="nginx"
        reloadKind="systemd"
      />,
    );

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), {
      target: { value: "user www-data;\nworker_processes 4;\n" },
    });

    expect(
      screen.getByRole("button", { name: "保存并重载 nginx" }),
    ).toBeInTheDocument();
  });

  it("save + reload flow: writes draft then calls /api/servers/[serverId]/reload and surfaces success", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        draft: {
          content: "user www-data;\n",
          byteSize: 15,
          updatedAt: "2026-06-15T01:00:00.000Z",
          lastModifiedMs: 1780999200000,
        },
      })
      .mockResolvedValueOnce({ success: true, byteSize: 42 })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" });

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=etc/nginx/nginx.conf"
        name="nginx.conf"
        fileEntryId="file_nginx"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="etc/nginx/nginx.conf"
        serverId="srv_1"
        reloadUnit="nginx"
        reloadKind="systemd"
      />,
    );

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), {
      target: { value: "user www-data;\nworker_processes 4;\n" },
    });
    await actor.click(screen.getByRole("button", { name: "保存并重载 nginx" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/servers/srv_1/reload", { kind: "systemd", unit: "nginx", storageNodeId: "node_1" }),
    );
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("已保存 42 B · 服务已重载");
    expect(status).toHaveTextContent("重载成功，无需 SSH 重连");
  });

  it("offers save and update for a Compose file, which has no unit, and updates the whole project", async () => {
    // The file list links compose.yaml with reloadKind=compose and no unit;
    // the button needed a unit and never showed.
    const actor = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({ draft: { content: "services: {}\n", byteSize: 13, updatedAt: "2026-06-15T01:00:00.000Z", lastModifiedMs: 1780999200000 } })
      .mockResolvedValueOnce({ success: true, byteSize: 20 })
      .mockResolvedValueOnce({ success: true, exitCode: 0, stdout: "", stderr: "" });

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=apps/web/compose.yaml"
        name="compose.yaml"
        fileEntryId="file_compose"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="apps/web/compose.yaml"
        serverId="srv_1"
        reloadKind="compose"
      />,
    );

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), { target: { value: "services:\n  web: {}\n" } });
    await actor.click(screen.getByRole("button", { name: "保存并更新 Compose 项目" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/api/servers/srv_1/reload",
        // The server resolves the node-relative path against its root.
        { kind: "compose", composeFile: { storageNodeId: "node_1", relativePath: "apps/web/compose.yaml" } },
      ),
    );
  });

  it("save + reload flow: shows reload stderr without closing editor when systemctl exits non-zero", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        draft: {
          content: "user www-data;\n",
          byteSize: 15,
          updatedAt: "2026-06-15T01:00:00.000Z",
          lastModifiedMs: 1780999200000,
        },
      })
      .mockResolvedValueOnce({ success: true, byteSize: 42 })
      .mockResolvedValueOnce({
        success: false,
        exitCode: 1,
        stdout: "",
        stderr: "Job for nginx.service failed because the unit has a bad config",
      });

    render(
      <TextPreviewClient
        href="/api/storage/sftp-download?nodeId=node_1&path=etc/nginx/nginx.conf"
        name="nginx.conf"
        fileEntryId="file_nginx"
        editable
        driver="SFTP"
        nodeId="node_1"
        relativePath="etc/nginx/nginx.conf"
        serverId="srv_1"
        reloadUnit="nginx"
        reloadKind="systemd"
      />,
    );

    await screen.findByText("可在线编辑 · 保存前可确认差异");
    await actor.click(screen.getByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在线编辑文件内容" }), {
      target: { value: "user www-data;\nbroken config\n" },
    });
    await actor.click(screen.getByRole("button", { name: "保存并重载 nginx" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("已保存 42 B · 服务重载失败");
    expect(alert).toHaveTextContent("exit=1");
    expect(alert).toHaveTextContent("bad config");
  });

  it("renders a synchronized line number gutter while the editor is open", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({
      draft: {
        content: "alpha\nbeta\ngamma\n",
        byteSize: 17,
        updatedAt: "2026-06-08T01:02:03.000Z",
        lastModifiedMs: 1780880523000,
      },
    });

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    await actor.click(await screen.findByRole("button", { name: "编辑" }));
    const gutter = await screen.findByTestId("editor-line-gutter");
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveAttribute("wrap", "off");
    expect(gutter).toHaveTextContent("1");
    expect(gutter).toHaveTextContent("2");
    expect(gutter).toHaveTextContent("3");
  });

  it.each(["ctrlKey", "metaKey"])("opens the diff with %s+S without writing the file", async (modifier) => {
    vi.mocked(api.get).mockResolvedValueOnce({ draft: { content: "alpha" } });
    render(<TextPreviewClient href="/readme" name="readme.txt" fileEntryId="file_1" editable />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const editor = screen.getByRole("textbox", { name: "在线编辑文件内容" });
    const save = () => fireEvent.keyDown(editor, { key: "s", [modifier]: true });
    expect(save()).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(editor, { target: { value: "alpha\nbeta" } });
    expect(screen.getByText("2 行")).toBeVisible();
    expect(save()).toBe(false);
    expect(screen.getByRole("dialog", { name: "保存前差异预览" })).toBeVisible();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("opens the in-editor find bar, counts matches, and lets users cycle through them", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({
      draft: {
        content: "alpha\nbeta alpha\nbeta\n",
        byteSize: 22,
        updatedAt: "2026-06-08T01:02:03.000Z",
        lastModifiedMs: 1780880523000,
      },
    });

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    await actor.click(await screen.findByRole("button", { name: "编辑" }));
    await actor.click(screen.getByRole("button", { name: "编辑器内搜索" }));

    const findInput = await screen.findByPlaceholderText("在编辑器内搜索");
    await actor.type(findInput, "alpha");

    // No match is auto-selected until the user navigates
    expect(await screen.findByTestId("editor-find-count")).toHaveTextContent("0 / 2");

    const editor = screen.getByRole("textbox", { name: "在线编辑文件内容" }) as HTMLTextAreaElement;
    // Place cursor at the start of the file
    editor.focus();
    editor.setSelectionRange(0, 0);

    // "next match" focuses the editor and selects the first occurrence
    await actor.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(editor).toHaveFocus();
    expect(editor.selectionStart).toBe(0);
    expect(editor.selectionEnd).toBe(5);
    expect(screen.getByTestId("editor-find-count")).toHaveTextContent("1 / 2");

    // "next" again moves to the second occurrence
    await actor.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(editor.selectionStart).toBe(11);
    expect(editor.selectionEnd).toBe(16);
    expect(screen.getByTestId("editor-find-count")).toHaveTextContent("2 / 2");

    // "previous" wraps back to the first occurrence
    await actor.click(screen.getByRole("button", { name: "上一个匹配" }));
    expect(editor.selectionStart).toBe(0);
    expect(editor.selectionEnd).toBe(5);
    expect(screen.getByTestId("editor-find-count")).toHaveTextContent("1 / 2");
  });

  it("closes the find bar and reports no match for an unknown query", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({
      draft: {
        content: "alpha\nbeta\n",
        byteSize: 11,
        updatedAt: "2026-06-08T01:02:03.000Z",
        lastModifiedMs: 1780880523000,
      },
    });

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    await actor.click(await screen.findByRole("button", { name: "编辑" }));
    await actor.click(screen.getByRole("button", { name: "编辑器内搜索" }));

    const findInput = await screen.findByPlaceholderText("在编辑器内搜索");
    await actor.type(findInput, "zzz");

    expect(await screen.findByTestId("editor-find-count")).toHaveTextContent("无匹配");

    await actor.click(screen.getByRole("button", { name: "关闭搜索" }));
    expect(screen.queryByPlaceholderText("在编辑器内搜索")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "在线编辑文件内容" })).toHaveFocus();
  });

  it("indents the current line when Tab is pressed and unindents with Shift+Tab", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({
      draft: {
        content: "alpha\nbeta\n",
        byteSize: 11,
        updatedAt: "2026-06-08T01:02:03.000Z",
        lastModifiedMs: 1780880523000,
      },
    });

    render(<TextPreviewClient href="/download/readme.txt" name="readme.txt" fileEntryId="file_1" editable />);

    await actor.click(await screen.findByRole("button", { name: "编辑" }));
    const editor = await screen.findByRole("textbox", { name: "在线编辑文件内容" }) as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 0);

    fireEvent.keyDown(editor, { key: "Tab" });
    await waitFor(() => expect(editor).toHaveValue("\talpha\nbeta\n"));

    // Place cursor at end of line 1 (after the inserted tab) so Shift+Tab unindents line 1
    await new Promise((r) => requestAnimationFrame(r));
    editor.setSelectionRange(1, 1);

    fireEvent.keyDown(editor, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(editor).toHaveValue("alpha\nbeta\n"));
  });

  it("leaves Tab and Escape to the input method while a candidate is being composed", async () => {
    // Tab moves between candidates and Escape drops them: the editor indented the line under the composition and
    // closed its find bar instead.
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ draft: { content: "alpha\nbeta\n", updatedAt: "2026-05-06T00:00:00.000Z", lastModifiedMs: 1 } });
    render(<TextPreviewClient href="/download/notes.txt" name="notes.txt" fileEntryId="file_1" editable />);
    await actor.click(await screen.findByRole("button", { name: "编辑" }));
    const editor = await screen.findByRole("textbox", { name: "在线编辑文件内容" }) as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 0);

    fireEvent.keyDown(editor, { key: "Tab", isComposing: true });
    fireEvent.keyDown(editor, { key: "Tab", keyCode: 229 });
    expect(editor).toHaveValue("alpha\nbeta\n");

    fireEvent.keyDown(editor, { key: "f", ctrlKey: true });
    const find = await screen.findByRole("search");
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
    expect(find).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("search")).not.toBeInTheDocument());
  });

  it("shows a file the edit API refuses as too large read-only, instead of an error (a log could only be downloaded)", async () => {
    vi.mocked(api.get)
      .mockRejectedValueOnce(new ApiError(400, { code: "VALIDATION_FAILED", message: "too large" }));
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response("first line\nsecond line\n"));

    render(<TextPreviewClient href="/download/big.log" name="big.log" fileEntryId="file_9" editable />);

    expect(await screen.findByText("first line")).toBeInTheDocument();
    expect(screen.getByText("文件超过在线编辑的大小上限，已改为只读预览；需要修改请下载后编辑。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
    expect(screen.queryByText("可在线编辑 · 保存前可确认差异")).not.toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/api/files/editable/file_9", expect.anything());
    expect(apiRequest).toHaveBeenCalledWith("/download/big.log", expect.objectContaining({ raw: true }));
    expect(api.get).toHaveBeenCalledBefore(vi.mocked(apiRequest));
  });

  it("falls back the same way for a remote file over the SFTP read limit (413)", async () => {
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiError(413, { error: "too large" }));
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response("remote line\n"));

    render(<TextPreviewClient href="/download/app.log" name="app.log" fileEntryId="file_8" editable driver="SFTP" nodeId="node_1" relativePath="logs/app.log" />);

    expect(await screen.findByText("remote line")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
  });

  it("says why the server refused a read-only preview, and falls back to the status when it said nothing", async () => {
    // The download is read as it comes, so its refusal was shown as "加载失败：403" whatever the server answered.
    vi.mocked(apiRequest).mockResolvedValueOnce(new Response(JSON.stringify({ code: "FORBIDDEN", error: "Forbidden", message: "没有此存储节点或路径的访问授权" }), { status: 403 }));
    const first = render(<TextPreviewClient href="/download/notes.txt" name="notes.txt" />);
    expect(await screen.findByText("没有此存储节点或路径的访问授权")).toBeInTheDocument();
    first.unmount();

    vi.mocked(apiRequest).mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    render(<TextPreviewClient href="/download/notes.txt" name="notes.txt" />);
    expect(await screen.findByText("加载失败：502")).toBeInTheDocument();
    expect(screen.queryByText(/Bad Gateway/)).not.toBeInTheDocument();
  });

  it("still reports a real failure (no permission, server error) instead of quietly showing a read-only copy", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new ApiError(403, { code: "FORBIDDEN", message: "no access" }));

    render(<TextPreviewClient href="/download/secret.txt" name="secret.txt" fileEntryId="file_7" editable />);

    expect(await screen.findByText("no access")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledOnce();
    expect(apiRequest).not.toHaveBeenCalled();
  });
});
