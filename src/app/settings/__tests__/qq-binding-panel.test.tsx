import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/http/api-client", async (original) => ({ ...await original<typeof import("@/lib/http/api-client")>(), api: { post } }));

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { QqBindingPanel } from "../qq-binding-panel";

const settings = { "qq.enabled": "true", "qq.appId": "102012345", "qq.appSecret": "***" };
const start = () => fireEvent.click(screen.getByRole("button", { name: "绑定我的 QQ" }));

beforeEach(() => { post.mockReset(); });

describe("linking a QQ account on the settings page", () => {
  it("shows a number to send the bot and hands over the account that sent it", async () => {
    const onFound = vi.fn();
    let answer!: (value: { openId: string | null }) => void;
    // The first request ends without a message: the page keeps listening with the same number.
    post.mockResolvedValueOnce({ openId: null }).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    renderWithI18n(<QqBindingPanel settings={settings} onFound={onFound} />);
    start();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const { code } = post.mock.calls[0]![1] as { code: string };
    expect(code).toMatch(/^\d{6}$/);
    expect(post.mock.calls[1]!.slice(0, 2)).toEqual(["/api/settings/qq-binding", { appId: "102012345", appSecret: "***", code }]);
    expect(screen.getByRole("status")).toHaveTextContent(code);
    answer({ openId: "A1B2C3D4E5F6A1B2" });
    await screen.findByText("已找到你的 QQ，保存后生效");
    expect(onFound).toHaveBeenCalledExactlyOnceWith("A1B2C3D4E5F6A1B2");
    expect(screen.queryByText(code)).not.toBeInTheDocument();
  });

  it("says when nobody wrote, why it failed, and stops on request", async () => {
    renderWithI18n(<QqBindingPanel settings={settings} onFound={vi.fn()} />);
    post.mockResolvedValue({ openId: null });
    start();
    await screen.findByText(/没有等到消息/);
    expect(post).toHaveBeenCalledTimes(5);
    post.mockRejectedValue(new Error("绑定失败：QQ: invalid appid or secret"));
    start();
    await screen.findByText(/invalid appid or secret/);
    let signal: AbortSignal | undefined;
    post.mockImplementation((_url, _body, init: { signal: AbortSignal }) => { signal = init.signal; return new Promise(() => undefined); });
    start();
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    expect(signal?.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "绑定我的 QQ" })).toBeEnabled();
  });

  it("waits for the bot's AppID and secret", () => {
    renderWithI18n(<QqBindingPanel settings={{ ...settings, "qq.appSecret": "" }} onFound={vi.fn()} />);
    expect(screen.getByRole("button", { name: "绑定我的 QQ" })).toBeDisabled();
    expect(screen.getByText("请先填写 AppID 和 AppSecret")).toBeInTheDocument();
  });
});
