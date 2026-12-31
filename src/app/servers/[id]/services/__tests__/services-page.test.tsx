/**
 * The services of a server: what needs attention first, a restart followed to its end in the row, a severe change
 * asked about once, and a server that cannot be read saying so.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { ManagedService } from "@/lib/server-services/types";
import { ServerServicesClient } from "../services-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => "/servers/srv-1/services", useSearchParams: () => new URLSearchParams() }));

const service = (name: string, overrides: Partial<ManagedService> = {}): ManagedService => ({
  name, description: "", state: "running", startup: "boot", delayed: false, since: "2026-12-22T08:00:00Z",
  attention: null, exitCode: null, result: null, platformOwn: false, actions: ["restart", "stop", "disable"], ...overrides,
});
const NGINX = service("nginx.service", { description: "A high performance web server" });
const BROKEN = service("app.service", { state: "failed", since: null, attention: "failed", exitCode: 3, result: "exit-code", actions: ["restart", "disable"] });
const IDLE = service("cups.service", { state: "stopped", since: null, startup: "manual", actions: ["start", "enable"] });
const AGENT = service("vch-agent.service", { platformOwn: true, actions: [] });

/** The list, and the request each filed command is followed through. */
function answer(services: ManagedService[], command?: () => object) {
  vi.mocked(api.get).mockImplementation(async (url: string) => (url.startsWith("/api/commands/")
    ? { command: { id: "cmd-1", ...command?.() } }
    : { system: "systemd", services, transport: "agent", readAt: "2026-12-23T03:00:00Z" }) as never);
}
const page = (props: Partial<Parameters<typeof ServerServicesClient>[0]> = {}, locale: "zh" | "en" = "zh") => renderWithI18n(
  <ServerServicesClient server={{ id: "srv-1", name: "web-1", windows: false }} canFile canFollow canAskAi {...props} />, { locale });
const row = (name: string) => screen.getByText(name).closest("[data-service]") as HTMLElement;
const listReads = () => vi.mocked(api.get).mock.calls.filter(([url]) => url === "/api/servers/srv-1/services").length;

beforeEach(() => { vi.resetAllMocks(); sessionStorage.clear(); });

describe("the services page", () => {
  it("opens on what needs attention, and finds the others by filter and search", async () => {
    answer([BROKEN, NGINX, IDLE, AGENT]);
    page();
    expect(await screen.findByText("app.service")).toBeInTheDocument();
    expect(row("app.service")).toHaveTextContent("启动失败");
    expect(row("app.service")).toHaveTextContent("退出码 3");
    expect(screen.queryByText("nginx.service")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /全部/ }));
    expect(screen.getByText("cups.service")).toBeInTheDocument();
    expect(within(row("vch-agent.service")).queryByRole("button", { name: "重启" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索服务" }), { target: { value: "web server" } });
    expect(screen.getByText("nginx.service")).toBeInTheDocument();
    expect(screen.queryByText("cups.service")).toBeNull();
  });

  it("follows a restart to its end in the row and reads the list again", async () => {
    answer([NGINX], () => ({ status: "COMPLETED", targets: [{ status: "COMPLETED" }] }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    page();
    await screen.findByText("nginx.service");
    fireEvent.click(within(row("nginx.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("已重启"), { timeout: 5_000 });
    expect(api.post).toHaveBeenCalledWith("/api/servers/srv-1/services", { action: "restart", name: "nginx.service", idempotencyKey: expect.stringMatching(/^service-ui:/) });
    await waitFor(() => expect(listReads()).toBeGreaterThan(1));
  });

  it("keeps a lost restart receipt per service even while another row is submitted", async () => {
    answer([NGINX, BROKEN], () => ({ status: "PENDING_APPROVAL" }));
    vi.mocked(api.post).mockRejectedValueOnce(new Error("lost answer"))
      .mockResolvedValue({ commandId: "cmd-1", status: "PENDING_APPROVAL", requiresApproval: true, riskLevel: "medium" });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    const restart = (name: string) => fireEvent.click(within(row(name)).getByRole("button", { name: "重启" }));
    restart("nginx.service");
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("lost answer"));
    restart("app.service");
    await waitFor(() => expect(row("app.service")).toHaveTextContent("等待审批"));
    restart("nginx.service");
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("等待审批"));
    const keys = vi.mocked(api.post).mock.calls.map(([, body]) => (body as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toMatch(/^service-ui:/);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
  });

  it("says why a start failed, with the log and the request at hand", async () => {
    answer([IDLE], () => ({ status: "FAILED", targets: [{ status: "FAILED", stderr: "\nJob for cups.service failed because the control process exited\nSee systemctl status" }] }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    fireEvent.click(within(row("cups.service")).getByRole("button", { name: "启动" }));
    await waitFor(() => expect(row("cups.service")).toHaveTextContent("失败：Job for cups.service failed because the control process exited"), { timeout: 5_000 });
    expect(within(row("cups.service")).getByRole("button", { name: "查看日志" })).toBeInTheDocument();
    expect(within(row("cups.service")).getByRole("link", { name: "查看申请" })).toHaveAttribute("href", expect.stringContaining("cmd-1"));
  });

  it("says that a change waits for approval, and where", async () => {
    answer([NGINX], () => ({ status: "PENDING_APPROVAL" }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "PENDING_APPROVAL", requiresApproval: true, riskLevel: "high" });
    page();
    await screen.findByText("nginx.service");
    fireEvent.click(within(row("nginx.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("等待审批"));
    expect(within(row("nginx.service")).getByRole("link", { name: "查看申请" })).toBeInTheDocument();
  });

  it("asks once before a change that can cut the server off, and sends it when it is confirmed", async () => {
    answer([service("ssh.service", { actions: ["stop"] })], () => ({ status: "COMPLETED", targets: [{ status: "COMPLETED" }] }));
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "请先确认", details: { requiresConfirmation: true, riskLevel: "high", riskReasons: ["high.access_cut"] } }))
      .mockResolvedValueOnce({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "high" });
    page();
    await screen.findByText("ssh.service");
    fireEvent.click(within(row("ssh.service")).getByRole("button", { name: "停止" }));
    const dialog = await screen.findByRole("dialog", { name: "停止 ssh.service？" });
    expect(dialog).toHaveTextContent("它会在“web-1”上立即执行，没有人再审批。");
    expect(row("ssh.service")).not.toHaveTextContent("失败");
    fireEvent.click(within(dialog).getByRole("button", { name: "停止" }));
    const first = vi.mocked(api.post).mock.calls[0]![1] as { idempotencyKey: string };
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith("/api/servers/srv-1/services", {
      action: "stop", name: "ssh.service", acknowledgeRisk: true, idempotencyKey: first.idempotencyKey,
    }));
    await waitFor(() => expect(row("ssh.service")).toHaveTextContent("已停止"), { timeout: 5_000 });
    expect(screen.queryByRole("dialog", { name: "停止 ssh.service？" })).toBeNull();
  });

  it("offers a reader the list and the log, and no change", async () => {
    answer([NGINX]);
    page({ canFile: false }, "en");
    expect(await screen.findByText("nginx.service")).toBeInTheDocument();
    expect(screen.getByText("You can see the services but cannot file commands.")).toBeInTheDocument();
    expect(within(row("nginx.service")).queryByRole("button", { name: "Restart" })).toBeNull();
  });

  it("follows a command that was still running when the page was left, and says once how it ended", async () => {
    answer([NGINX], () => ({ status: "RUNNING", targets: [{ status: "RUNNING" }] }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    const first = page();
    await screen.findByText("nginx.service");
    fireEvent.click(within(row("nginx.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("正在重启"));
    first.unmount();

    answer([NGINX], () => ({ status: "COMPLETED", targets: [{ status: "COMPLETED" }] }));
    const second = page();
    await screen.findByText("nginx.service");
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("已重启"), { timeout: 5_000 });
    second.unmount();

    page();
    await screen.findByText("nginx.service");
    expect(row("nginx.service")).not.toHaveTextContent("已重启");
  });

  it("stops following a request that is gone, instead of asking for it for ever", async () => {
    sessionStorage.setItem("vch-service-commands:srv-1", JSON.stringify({ "nginx.service": { action: "restart", phase: "running", commandId: "cmd-old" }, "app.service": { action: "explode", commandId: "x" } }));
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/commands/")) throw new ApiError(404, { code: "NOT_FOUND", message: "没有这个命令" });
      return { system: "systemd", services: [NGINX, BROKEN], transport: "agent", readAt: "2026-12-23T03:00:00Z" } as never;
    });
    page();
    fireEvent.click(await screen.findByRole("tab", { name: /全部/ }));
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("结果未知"), { timeout: 5_000 });
    expect(sessionStorage.getItem("vch-service-commands:srv-1")).toBeNull();
    expect(vi.mocked(api.get).mock.calls.filter(([url]) => String(url).startsWith("/api/commands/")).map(([url]) => url)).toEqual(["/api/commands/cmd-old"]);
  });

  it("says what a refusal in the server's own words asks for, and hands it to the assistant", async () => {
    answer([NGINX], () => ({ status: "FAILED", targets: [{ status: "FAILED", stderr: "sudo: a password is required\n" }] }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    page();
    await screen.findByText("nginx.service");
    fireEvent.click(within(row("nginx.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(row("nginx.service")).toHaveTextContent("登录账号需要免密码的 sudo"), { timeout: 5_000 });
    expect(decodeURIComponent(within(row("nginx.service")).getByRole("link", { name: "问 AI" }).getAttribute("href")!).replaceAll("+", " "))
      .toContain("对服务 nginx.service 执行“重启”失败了：sudo: a password is required");
  });

  it("keeps a service that was repaired or stopped here in sight, with how it went", async () => {
    const ended = () => ({ status: "COMPLETED", targets: [{ status: "COMPLETED" }] });
    answer([BROKEN, NGINX], ended);
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    page();
    await screen.findByText("app.service");
    answer([service("app.service"), NGINX], ended);
    fireEvent.click(within(row("app.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(row("app.service")).toHaveTextContent("运行中"), { timeout: 5_000 });
    expect(row("app.service")).toHaveTextContent("已重启");
    expect(screen.getByRole("tab", { name: /需要留意/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("nginx.service")).toBeNull();
  });

  it("asks before what this site itself needs is stopped, and says what follows", async () => {
    const database = service("postgresql.service", { actions: ["restart", "stop", "disable"], platformNeeds: true });
    answer([database, service("vcontrolhub-next.service", { platformOwn: true, actions: [] })], () => ({ status: "COMPLETED", targets: [{ status: "COMPLETED" }] }));
    vi.mocked(api.post).mockResolvedValue({ commandId: "cmd-1", status: "RUNNING", requiresApproval: false, riskLevel: "medium" });
    page();
    await screen.findByText("postgresql.service");
    expect(row("postgresql.service")).toHaveTextContent("VControlHub 自己在用");
    expect(row("vcontrolhub-next.service")).toHaveTextContent("VControlHub 自己：不在此页更改");
    fireEvent.click(within(row("postgresql.service")).getByRole("button", { name: /更多操作/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "停止" }));
    const dialog = await screen.findByRole("dialog", { name: "停止 postgresql.service？" });
    expect(dialog).toHaveTextContent("停了它，这个网站就打不开");
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    // A restart leaves it running: one press, as everywhere.
    fireEvent.click(within(row("postgresql.service")).getByRole("button", { name: "重启" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/servers/srv-1/services", {
      action: "restart", name: "postgresql.service", idempotencyKey: expect.stringMatching(/^service-ui:/),
    }));
  });

  it("does not offer a log to an account that may not read what commands print", async () => {
    answer([NGINX, BROKEN]);
    page({ canFile: false, canFollow: false, canAskAi: false });
    await screen.findByText("app.service");
    expect(within(row("app.service")).queryByRole("button")).toBeNull();
  });

  it("says why a server's services cannot be read, with a way to try again and to its details", async () => {
    // The marks are read beside the list: only the list fails.
    answer([]);
    vi.mocked(api.get).mockRejectedValueOnce(new ApiError(502, { code: "SERVICE_UNAVAILABLE", message: "无法连接服务器：SSH handshake timed out" }));
    page();
    expect(await screen.findByText("无法连接服务器：SSH handshake timed out")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开服务器详情" })).toBeInTheDocument();
    answer([NGINX]);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("nginx.service")).toBeInTheDocument();
  });
});
