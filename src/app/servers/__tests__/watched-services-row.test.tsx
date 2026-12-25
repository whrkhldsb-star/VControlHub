/** The line about the watched services in a server's details says how each stands, not only that some run. */
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { ServiceWatchDto, ServiceWatchListDto } from "@/lib/server-services/watch-types";
import { WatchedServicesRow } from "../watched-services-row";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const mark = (name: string, overrides: Partial<ServiceWatchDto> = {}): ServiceWatchDto => ({
  name, state: "running", exitCode: null, down: false, resting: false, seenAt: "2026-12-23T03:00:00Z", downSince: null, ...overrides,
});
const answer = (watches: ServiceWatchDto[], checkError: string | null = null) => vi.mocked(api.get).mockResolvedValue({
  watches, checkedAt: "2026-12-23T03:00:00Z", checkError, canMark: true, rule: null,
} satisfies ServiceWatchListDto as never);

describe("the watched services of a server's details", () => {
  beforeEach(() => vi.resetAllMocks());

  it("does not count a failed one whose alert rests among those that run", async () => {
    answer([mark("cron.service"), mark("nginx.service"), mark("maibot.service", { state: "failed", resting: true }), mark("new.service", { state: null, seenAt: null })]);
    renderWithI18n(<WatchedServicesRow serverId="srv-1" />);
    expect(await screen.findByText(/关注的服务：/)).toHaveTextContent("关注的服务：2 个运行中、maibot.service 启动失败（提醒已暂停）、1 个尚未检查");
    expect(screen.getByRole("link", { name: "查看服务" })).toHaveAttribute("href", "/servers/srv-1/services");
  });

  it("says that what it shows is older when the last check could not read the server", async () => {
    answer([mark("cron.service"), mark("nginx.service", { state: "stopped", down: true })], "connect ECONNREFUSED");
    renderWithI18n(<WatchedServicesRow serverId="srv-1" />, { locale: "en" });
    const line = await screen.findByText(/Watched services:/);
    expect(line).toHaveTextContent("Watched services: 1 running, nginx.service: Stopped · the last check could not read this server; this is what was seen before");
    expect(line.closest("p")).toHaveClass("text-[var(--danger)]");
  });

  it("is not there when nothing is watched", async () => {
    answer([]);
    const { container } = renderWithI18n(<WatchedServicesRow serverId="srv-1" />);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.querySelector("p")).toBeNull();
  });
});
