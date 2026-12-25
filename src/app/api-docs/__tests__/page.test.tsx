import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ApiDocsPageClient from "../api-docs-page-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const spec = {
  info: { description: "本地 API 说明" },
  tags: [{ name: "系统", description: "系统接口" }],
  paths: {
    "/health": {
      get: { tags: ["系统"], summary: "健康检查", responses: { "200": { description: "OK" } } },
    },
    "/test": {
      get: {
        tags: ["系统"],
        summary: "测试参数",
        parameters: [
          { name: "id", in: "query", description: "标识" },
        ],
        responses: { "200": { description: "OK" } },
      },
    },
  },
};

describe("ApiDocsPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders OpenAPI routes locally without injecting external Scalar assets", async () => {
    const appendSpy = vi.spyOn(document.head, "appendChild");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      json: async () => spec,
    } as Response);

    render(<ApiDocsPageClient />);

    expect(await screen.findByRole("heading", { name: "API 文档" })).toBeInTheDocument();
    expect(await screen.findByText("健康检查")).toBeInTheDocument();
    expect(screen.getByText("/api/health")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "OpenAPI JSON" })).toHaveAttribute("href", "/api/docs/openapi.json");
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/docs/openapi.json", expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) })));
    // Count templates are now i18n-aware and produce "{count}/{total} 个接口" / "{count} 个接口" / "参数 {count}".
    expect(await screen.findByText("2/2 个接口")).toBeInTheDocument();
    expect(screen.getByText("2 个接口")).toBeInTheDocument();
    expect(screen.getByText("参数 1")).toBeInTheDocument();
    expect(appendSpy).not.toHaveBeenCalledWith(expect.objectContaining({ src: expect.stringContaining("scalar") }));
    expect(appendSpy).not.toHaveBeenCalledWith(expect.objectContaining({ href: expect.stringContaining("scalar") }));
  });

  it("opens with a quick start and says when a search matches no endpoint", async () => {
    const { fireEvent } = await import("@testing-library/react");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({ ok: true, json: async () => spec } as Response);

    render(<ApiDocsPageClient />);

    expect(await screen.findByText("快速上手")).toBeInTheDocument();
    expect(screen.getByText(/当前账号可查阅接口文档.*平台管理员调整身份模板/)).toBeVisible();
    expect(screen.queryByText(/在 API Token 页面创建/)).toBeNull();
    expect(screen.queryByRole("link", { name: "创建 API Token" })).toBeNull();
    expect(screen.getByText(/Authorization: Bearer/)).toBeVisible();
    await screen.findByText("健康检查");
    for (const value of ["/api/health", "/health"]) {
      fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
      expect(screen.getByText("1/2 个接口")).toBeVisible();
      expect(screen.getByText("/api/health")).toBeVisible();
    }
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz-nothing" } });
    expect(await screen.findByText("没有匹配的接口")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(await screen.findByText("健康检查")).toBeInTheDocument();
  });
});
