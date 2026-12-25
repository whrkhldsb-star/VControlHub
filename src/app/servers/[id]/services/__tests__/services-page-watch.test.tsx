/**
 * "Tell me when it stops" on the services page: marking and unmarking from a row's menu, the bell, the Watched filter,
 * the line about the rule a mark created, the paused line after a stop, and when the marks were last checked.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { ManagedService } from "@/lib/server-services/types";
import type { ServiceWatchDto, ServiceWatchListDto } from "@/lib/server-services/watch-types";
import { ServerServicesClient } from "../services-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => "/servers/srv-1/services", useSearchParams: () => new URLSearchParams() }));

const service = (name: string, overrides: Partial<ManagedService> = {}): ManagedService => ({
  name, description: "", state: "running", startup: "boot", delayed: false, since: "2026-12-22T08:00:00Z",
  attention: null, exitCode: null, result: null, platformOwn: false, actions: ["restart", "stop", "disable"], ...overrides,
});
const SERVICES = [service("maibot.service"), service("nginx.service"), service("napcat.service", { state: "stopped", since: null, actions: ["start", "enable"] }), service("vch-agent.service", { platformOwn: true, actions: [] })];
const mark = (name: string, overrides: Partial<ServiceWatchDto> = {}): ServiceWatchDto => ({
  name, state: "running", exitCode: null, down: false, resting: false, seenAt: "2026-12-23T03:00:00Z", downSince: null, ...overrides,
});

let marks: ServiceWatchDto[] = [];
let checkError: string | null = null;
let ruleState: "on" | "off" | "excluded" = "on";
function answer() {
  vi.mocked(api.get).mockImplementation(async (url: string) => (url.endsWith("/services/watches")
    ? { watches: marks, checkedAt: marks.length ? "2026-12-23T03:00:00Z" : null, checkError, canMark: true, rule: { id: "rule-1", name: "服务停止提醒", state: ruleState } } satisfies ServiceWatchListDto
    : { system: "systemd", services: SERVICES, transport: "agent", readAt: "2026-12-23T03:00:00Z" }) as never);
}
const page = (locale: "zh" | "en" = "zh") => renderWithI18n(
  <ServerServicesClient server={{ id: "srv-1", name: "web-1", windows: false }} canFile canFollow canAskAi />, { locale });
const row = (name: string) => screen.getByText(name).closest("[data-service]") as HTMLElement;
const openMenu = (name: string) => fireEvent.click(within(row(name)).getByRole("button", { name: /更多|More/ }));

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  marks = [];
  checkError = null;
  ruleState = "on";
  answer();
});

describe("watching a service from the services page", () => {
  it("marks a service from its menu and says that the rule was created", async () => {
    vi.mocked(api.post).mockImplementation(async () => {
      marks = [mark("maibot.service", { state: null, seenAt: null })];
      return { watch: marks[0], rule: { id: "rule-1", name: "服务停止提醒", state: "on" }, ruleCreated: "on" } as never;
    });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    expect(screen.queryByRole("tab", { name: /已关注/ })).toBeNull();
    openMenu("maibot.service");
    fireEvent.click(await screen.findByRole("menuitem", { name: "关注：停止时提醒我" }));
    expect(await screen.findByText("已创建告警规则“服务停止提醒”：关注的服务停止时会通知你。")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/servers/srv-1/services/watches", { name: "maibot.service" });
    expect(await within(row("maibot.service")).findByText("已关注：它停止时会提醒")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /已关注/ })).toBeInTheDocument();
  });

  it("says at the mark, and above the list, that a rule which is switched off tells nobody", async () => {
    ruleState = "off";
    vi.mocked(api.post).mockImplementation(async () => {
      marks = [mark("maibot.service")];
      return { watch: marks[0], rule: { id: "rule-1", name: "服务停止提醒", state: "off" }, ruleCreated: null } as never;
    });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    openMenu("maibot.service");
    fireEvent.click(await screen.findByRole("menuitem", { name: "关注：停止时提醒我" }));
    await waitFor(() => expect(screen.getAllByText("告警规则“服务停止提醒”已关闭：开启后才会提醒。")).toHaveLength(2));
    expect(screen.getAllByRole("link", { name: "告警规则" })[0]).toHaveAttribute("href", "/alert-rules");
  });

  it("says who is told by a rule that is on, and keeps the mark away from “stop” in the menu", async () => {
    vi.mocked(api.post).mockImplementation(async () => {
      marks = [mark("maibot.service")];
      return { watch: marks[0], rule: { id: "rule-1", name: "服务停止提醒", state: "on" }, ruleCreated: null } as never;
    });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    openMenu("maibot.service");
    await screen.findByRole("menuitem", { name: "关注：停止时提醒我" });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["关注：停止时提醒我", "查看日志", "取消开机启动", "停止"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "关注：停止时提醒我" }));
    expect(await screen.findByText("已关注 maibot.service：它停止时会通知你和告警规则“服务停止提醒”的接收人。")).toBeInTheDocument();
  });

  it("offers no mark for the platform's own Agent", async () => {
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    openMenu("vch-agent.service");
    expect(await screen.findByRole("menuitem", { name: "查看日志" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "关注：停止时提醒我" })).toBeNull();
  });

  it("lists the marked ones under Watched and first among all, and unmarks one", async () => {
    marks = [mark("napcat.service", { state: "stopped", resting: true })];
    vi.mocked(api.delete).mockImplementation(async () => { marks = []; return { ok: true } as never; });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /已关注/ }));
    expect(screen.getByText("napcat.service")).toBeInTheDocument();
    expect(screen.queryByText("maibot.service")).toBeNull();
    expect(row("napcat.service")).toHaveTextContent("提醒已暂停，直到它再次运行");
    fireEvent.click(screen.getByRole("tab", { name: /全部/ }));
    const names = [...document.querySelectorAll("[data-service]")].map((element) => element.getAttribute("data-service"));
    expect(names[0]).toBe("napcat.service");
    openMenu("napcat.service");
    fireEvent.click(await screen.findByRole("menuitem", { name: "取消关注" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/servers/srv-1/services/watches?name=napcat.service"));
    await waitFor(() => expect(screen.queryByRole("tab", { name: /已关注/ })).toBeNull());
  });

  it("opens on a watched service that stopped: the alert about it leads here", async () => {
    marks = [mark("napcat.service", { state: "stopped", down: true, downSince: "2026-12-23T02:00:00Z" })];
    page();
    expect(await screen.findByRole("tab", { name: /需要留意/ })).toHaveAttribute("aria-selected", "true");
    expect(row("napcat.service")).toHaveTextContent("已停止");
    expect(screen.queryByText("maibot.service")).toBeNull();
  });

  it("names a watched service that was removed from the server and takes its mark off", async () => {
    marks = [mark("old.service", { state: "gone", down: true })];
    vi.mocked(api.delete).mockImplementation(async () => { marks = []; return { ok: true } as never; });
    page();
    const line = (await screen.findByText("关注的服务 old.service 已不在这台服务器上。")).closest("p") as HTMLElement;
    fireEvent.click(within(line).getByRole("button", { name: "取消关注" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/servers/srv-1/services/watches?name=old.service"));
    await waitFor(() => expect(screen.queryByText(/已不在这台服务器上/)).toBeNull());
  });

  it("says when the marks were last checked and why the server could not be read", async () => {
    marks = [mark("maibot.service")];
    checkError = "The Agent did not answer";
    page();
    expect(await screen.findByText(/关注的服务上次检查于/)).toBeInTheDocument();
    expect(screen.getByText(/上次检查没能读取这台服务器：The Agent did not answer/)).toBeInTheDocument();
  });

  it("says in English that an administrator has to switch on a rule created switched off", async () => {
    vi.mocked(api.post).mockImplementation(async () => {
      marks = [mark("maibot.service", { state: null, seenAt: null })];
      return { watch: marks[0], rule: { id: "rule-1", name: "Service watch", state: "off" }, ruleCreated: "off" } as never;
    });
    page("en");
    fireEvent.click(await screen.findByRole("tab", { name: /All/ }));
    openMenu("maibot.service");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Watch: tell me when it stops" }));
    expect(await screen.findByText("Alert rule “Service watch” created but switched off: an administrator has to switch it on.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Alert rules" })).toHaveAttribute("href", "/alert-rules");
  });
});
