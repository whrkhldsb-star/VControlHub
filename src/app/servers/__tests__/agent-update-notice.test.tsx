import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { OutdatedAgent } from "@/lib/server/agent/outdated-agents";

const mocks = vi.hoisted(() => ({ post: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post: mocks.post },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));

import { AgentUpdateNotice } from "../agent-update-notice";

const LATEST = "vch-agent/0.2.7";
const server = (id: string, online = true): OutdatedAgent => ({ id, name: `server ${id}`, online });
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const updated = () => mocks.post.mock.calls.map(([url]) => url);

describe("updating the native Agents from the servers page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.post.mockReset().mockResolvedValue({ success: "started" });
    mocks.refresh.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("names the servers with an older Agent and offers the connected ones", () => {
    const { container } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[server("a"), server("b", false)]} />);
    expect(container).toHaveTextContent("2 台 Windows 服务器的 Agent 有新版本（vch-agent/0.2.7）");
    expect(container).toHaveTextContent("server b 的 Agent 不在线，连上后才能更新。");
    expect(screen.getByRole("button", { name: "更新 1 台" })).toBeInTheDocument();
  });

  it("says nothing when every Agent is current, and offers no press when none is connected", () => {
    const { rerender } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[]} />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<AgentUpdateNotice latest={LATEST} servers={[server("b", false)]} />);
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("updates the next server only once the one before runs the new version", async () => {
    const { container, rerender } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[server("a"), server("b")]} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "更新 2 台" })); });
    expect(container).toHaveTextContent("正在更新 server a 的 Agent（第 1 台，共 2 台）…");
    expect(container).toHaveTextContent("请让此页开着");
    await later(20_000);
    expect(mocks.refresh).toHaveBeenCalled();
    expect(updated()).toEqual(["/api/servers/a/agent"]);

    rerender(<AgentUpdateNotice latest={LATEST} servers={[server("b")]} />);
    await later(5_000);
    expect(updated()).toEqual(["/api/servers/a/agent", "/api/servers/b/agent"]);
    expect(mocks.post).toHaveBeenLastCalledWith("/api/servers/b/agent", { operation: "update-native-agent" }, expect.anything());
    expect(container).toHaveTextContent("正在更新 server b 的 Agent（第 2 台，共 2 台）…");
    expect(container).not.toHaveTextContent("请让此页开着");

    rerender(<AgentUpdateNotice latest={LATEST} servers={[]} />);
    await later(5_000);
    expect(container).toHaveTextContent("2 台服务器的 Agent 已是 vch-agent/0.2.7。");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("leaves the others alone when a server does not connect with the new version", async () => {
    const { container } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[server("a"), server("b")]} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "更新 2 台" })); });
    await later(5 * 60_000);
    expect(updated()).toEqual(["/api/servers/a/agent"]);
    expect(container).toHaveTextContent("server a 的 Agent 换上新版本后还没有重新连上，其余的没有更新。");
    // What is left can be tried again.
    expect(screen.getByRole("button", { name: "更新 2 台" })).toBeInTheDocument();
  });

  it("goes on with the next server when an update did not start, and says why", async () => {
    mocks.post.mockRejectedValueOnce(new ApiError(422, { code: "BUSINESS_RULE_FAILED", message: "更新没有开始，当前 Agent 保持不变：no route to github.com" }));
    const { container, rerender } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[server("a"), server("b")]} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "更新 2 台" })); });
    expect(updated()).toEqual(["/api/servers/a/agent", "/api/servers/b/agent"]);
    rerender(<AgentUpdateNotice latest={LATEST} servers={[server("a")]} />);
    await later(5_000);
    expect(container).toHaveTextContent("server a：更新没有开始，当前 Agent 保持不变：no route to github.com");
    expect(container).toHaveTextContent("1 台服务器的 Agent 已是 vch-agent/0.2.7。");
  });

  it("stops when the page is left", async () => {
    const { unmount } = renderWithI18n(<AgentUpdateNotice latest={LATEST} servers={[server("a"), server("b")]} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "更新 2 台" })); });
    unmount();
    await later(5 * 60_000);
    expect(updated()).toEqual(["/api/servers/a/agent"]);
  });
});
