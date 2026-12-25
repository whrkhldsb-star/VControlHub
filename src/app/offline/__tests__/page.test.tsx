import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import OfflinePage from "../page";
import { getServerLocale } from "@/lib/i18n/translations";

vi.mock("@/lib/i18n/translations", async (load) => ({
  ...await load<typeof import("@/lib/i18n/translations")>(),
  getServerLocale: vi.fn(async () => "zh"),
}));

describe("OfflinePage", () => {
  it("renders the offline title and description with i18n strings", async () => {
    render(await OfflinePage());
    const article = screen.getByRole("article");
    expect(article).toHaveAttribute("data-offline-document", "zh-CN");
    expect(article.querySelector('a[href=""]')).toHaveTextContent("重试连接");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("当前离线");
    expect(screen.getByText(/网络连接已断开/)).toBeInTheDocument();
  });

  it("includes translated labels in the public document before hydration", async () => {
    vi.mocked(getServerLocale).mockResolvedValueOnce("en");
    render(await OfflinePage());
    expect(screen.getByRole("article")).toHaveAttribute("data-offline-document", "en");
    expect(screen.getByRole("heading")).toHaveTextContent("You're offline");
    expect(screen.getByRole("button")).toHaveTextContent("Retry connection");
  });

  it("explains that authenticated pages are not cached offline", async () => {
    render(await OfflinePage());
    expect(screen.getByText(/不会存储到离线缓存/)).toBeInTheDocument();
  });

  it("retries the address that failed, and offers the dashboard as a fallback", async () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
    try {
      render(await OfflinePage());
      fireEvent.click(screen.getByRole("button", { name: /重试连接/ }));
      expect(reload).toHaveBeenCalled();
      expect(screen.getByRole("link", { name: "打开仪表盘" })).toHaveAttribute("href", "/dashboard");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });
});
