import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AuditLogClient } from "../audit-client";
import { APP_TIME_ZONE, appTimeZoneDateKey } from "@/lib/datetime/time-zone";
import { api, apiRequest } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() }, apiRequest: vi.fn() }));

vi.mock("@/lib/datetime/time-zone", async original => ({ ...await original<typeof import("@/lib/datetime/time-zone")>(), APP_TIME_ZONE: "America/New_York" }));

const auditResponse = {
  logs: [
    {
      id: "audit_1",
      actorType: "USER",
      actorId: "user_1",
      action: "server.delete",
      severity: "WARNING",
      detail: { serverId: "srv_1", name: "生产节点" },
      createdAt: "2026-01-01T00:00:00.000Z",
      actor: { username: "admin", displayName: "管理员" },
    },
  ],
  total: 1,
  page: 1,
  pageSize: 50,
  totalPages: 1,
};

describe("AuditLogClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("explains the actor boundary to members and offers the switch only to platform admins", async () => {
    window.history.replaceState({}, "", "/audit?actorId=user_1&from=2026-12-07T00%3A00&to=2026-12-13T23%3A59");
    vi.mocked(api.get).mockResolvedValue(auditResponse);
    vi.mocked(api.post).mockRejectedValueOnce(new Error("切换失败"));
    const { rerender } = render(<AuditLogClient customerScope="own" />);
    expect(await screen.findByText(/不含个人改密/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /切换到全部客户/ })).toBeNull();
    rerender(<AuditLogClient customerScope="selected" />);
    await userEvent.click(screen.getByRole("button", { name: /切换到全部客户/ }));
    expect(api.post).toHaveBeenCalledWith("/api/teams/switch", { teamId: null });
    expect(await screen.findByText("切换失败")).toBeVisible();
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toMatchObject({
      actorId: "user_1", from: "2026-12-07T00:00", to: "2026-12-13T23:59",
    });
    rerender(<AuditLogClient />);
    expect(screen.queryByText(/不含个人改密/)).toBeNull();
    window.history.replaceState({}, "", "/audit");
  });

  it("surfaces audit log load failures instead of showing an empty audit trail", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("审计数据库暂时不可用"));

    render(<AuditLogClient />);

    expect(await screen.findByRole("alert")).toHaveTextContent("审计数据库暂时不可用");
    expect(screen.queryByText("暂无审计日志")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("tells a filter that matched nothing from an empty log, and clears it", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ logs: [], total: 0, page: 1, pageSize: 50, totalPages: 0 });

    window.history.replaceState({}, "", "/audit?action=server.delete&actorType=USER");
    render(<AuditLogClient />);

    expect((await screen.findAllByText("没有匹配的日志")).length).toBeGreaterThan(0);
    expect(window.location.search).toContain("action=server.delete");
    expect(window.location.search).toContain("actorType=USER");
    expect(screen.queryByText("暂无审计日志")).not.toBeInTheDocument();
    await actor.click(screen.getAllByRole("button", { name: "清除筛选" })[0]!);
    expect((await screen.findAllByText("暂无审计日志")).length).toBeGreaterThan(0);
  });

  it("keeps existing audit rows visible when refresh fails", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce(auditResponse)
      .mockRejectedValueOnce(new Error("刷新审计日志失败"));

    render(<AuditLogClient />);

    expect(await screen.findByText("删除服务器")).toBeInTheDocument();
    expect(screen.getAllByText("警告").length).toBeGreaterThan(1);
    expect(screen.getAllByText("用户").length).toBeGreaterThan(1);
    expect(screen.queryByText("WARNING")).not.toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "刷新" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("刷新审计日志失败");
    expect(screen.getAllByText("删除服务器").length).toBeGreaterThan(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
  });

  it.each(["America/New_York", "Asia/Shanghai"].flatMap(zone => ["2026-01-15", "2026-07-15"].map(day => [zone, day] as const)))(
    "uses the displayed minute for list and export in %s on %s", async (zone, day) => {
      vi.stubEnv("TZ", zone);
      const instant = new Date(`${day}T12:30:14Z`);
      const clock = new Intl.DateTimeFormat("en-GB", { timeZone: APP_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
      const wall = `${appTimeZoneDateKey(instant, APP_TIME_ZONE)}T${clock}`;
      const params = new URLSearchParams({ from: wall, to: wall });
      window.history.replaceState({}, "", `/audit?${params}`);
      vi.mocked(api.get).mockResolvedValue(auditResponse);
      vi.mocked(apiRequest).mockResolvedValue(Response.json({}, { status: 403 }));
      try {
        render(<AuditLogClient />, { locale: "en" });
        expect(await screen.findByLabelText("From")).toHaveAccessibleDescription(expect.stringContaining(APP_TIME_ZONE));
        await userEvent.click(screen.getByRole("button", { name: /export csv/i }));
        for (const path of ["/api/audit?", "/api/audit/export?"]) {
          const call = [...vi.mocked(api.get).mock.calls, ...vi.mocked(apiRequest).mock.calls].find(([url]) => String(url).startsWith(path));
          const wire = new URL(String(call?.[0]), "http://test").searchParams;
          expect(wire.get("from")).toBe(`${day}T12:30:00.000Z`);
          expect(wire.get("to")).toBe(`${day}T12:30:59.999Z`);
        }
      } finally { window.history.replaceState({}, "", "/"); vi.unstubAllEnvs(); }
    });

  it.each([["from", "From"], ["to", "To"]])("blocks the list and CSV until a nonexistent spring-forward %s is corrected", async (field, label) => {
    window.history.replaceState({}, "", `/audit?${field}=2026-03-08T02:30`);
    vi.mocked(api.get).mockResolvedValue(auditResponse);
    try {
      render(<AuditLogClient />, { locale: "en" });
      const input = screen.getByLabelText(label);
      expect(input).toHaveValue("2026-03-08T02:30");
      expect(input).toHaveAccessibleDescription(expect.stringContaining("this time does not exist in America/New_York"));
      expect(screen.getByRole("alert")).toHaveTextContent(label);
      const csv = screen.getByRole("button", { name: /export csv/i });
      expect(csv).toBeDisabled();
      await userEvent.click(csv);
      expect(api.get).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "2026-03-08T03:30" } });
      await waitFor(() => expect(api.get).toHaveBeenCalledOnce());
      expect(csv).toBeEnabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally { window.history.replaceState({}, "", "/"); }
  });

  it("includes both occurrences of the fall-back minute in the list and CSV", async () => {
    window.history.replaceState({}, "", "/audit?from=2026-11-01T01:30&to=2026-11-01T01:30");
    vi.mocked(api.get).mockResolvedValue(auditResponse);
    vi.mocked(apiRequest).mockResolvedValue(Response.json({}, { status: 403 }));
    try {
      render(<AuditLogClient />, { locale: "en" });
      await userEvent.click(screen.getByRole("button", { name: /export csv/i }));
      for (const path of ["/api/audit?", "/api/audit/export?"]) {
        const call = [...vi.mocked(api.get).mock.calls, ...vi.mocked(apiRequest).mock.calls].find(([url]) => String(url).startsWith(path));
        const wire = new URL(String(call?.[0]), "http://test").searchParams;
        expect(wire.get("from")).toBe("2026-11-01T05:30:00.000Z");
        expect(wire.get("to")).toBe("2026-11-01T06:30:59.999Z");
      }
    } finally { window.history.replaceState({}, "", "/"); }
  });

  it("opens the whole record from its row", async () => {
    // The detail column is one truncated line; a long record could not be read on the page at all.
    const user = userEvent.setup();
    const long = { serverId: "srv_1", name: "生产节点", reason: "x".repeat(300), change: { enabled: { from: true, to: false } } };
    vi.mocked(api.get).mockResolvedValue({ ...auditResponse, logs: [{ ...auditResponse.logs[0]!, detail: long }] });

    render(<AuditLogClient />);
    const [open] = await screen.findAllByRole("button", { name: "查看完整记录" });
    await user.click(open!);

    const dialog = screen.getByRole("dialog", { name: "删除服务器" });
    expect(within(dialog).getByText("管理员")).toBeInTheDocument();
    expect(within(dialog).getByText("警告")).toBeInTheDocument();
    // Every field of the detail, whole, nested values as JSON.
    // Known fields by name ("原因" for reason), the key kept as the tooltip; others by their key.
    expect(within(dialog).getByText("原因")).toHaveAttribute("title", "reason");
    expect(within(dialog).getByText("change")).toBeInTheDocument();
    expect(within(dialog).getByText("x".repeat(300))).toBeInTheDocument();
    expect(within(dialog).getByText('{"enabled":{"from":true,"to":false}}')).toBeInTheDocument();
  });

  it("[U5-10] reads a server save as the settings it changed, credentials first, and marks a save recorded before that", async () => {
    const user = userEvent.setup();
    const save = { ...auditResponse.logs[0]!, action: "server.update", severity: "INFO" };
    vi.mocked(api.get).mockResolvedValue({ ...auditResponse, total: 2, logs: [
      { ...save, id: "audit_2", detail: { serverId: "srv_1", name: "生产节点",
        changes: { description: { before: "旧描述", after: "新描述" }, rdpPassword: { credential: "replaced" } } } },
      { ...save, id: "audit_3", detail: { serverId: "srv_1", fields: ["description", "rdpPassword"] } },
    ] });

    render(<AuditLogClient />);
    const [changed, legacy] = await screen.findAllByRole("button", { name: "查看完整记录" });
    expect(changed).toHaveTextContent("名称：生产节点、RDP 密码：已替换；描述：旧描述 → 新描述");
    await user.click(changed!);
    let dialog = screen.getByRole("dialog", { name: "更新服务器" });
    expect(within(dialog).getByText("改动")).toHaveAttribute("title", "changes");
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["RDP 密码：已替换", "描述：旧描述 → 新描述"]);
    await user.click(within(dialog).getByRole("button", { name: "关闭" }));

    await user.click(legacy!);
    dialog = screen.getByRole("dialog", { name: "更新服务器" });
    expect(within(dialog).getByText("提交的字段")).toHaveAttribute("title", "fields");
    expect(within(dialog).getByText("当时只记录了表单提交的字段，未记录实际改动：描述、RDP 密码")).toBeInTheDocument();
  });

  it("exports what the search box shows right after it is cleared", async () => {
    // The export read the 350 ms debounced copy and still sent the old keyword. It is fetched now:
    // window.open(…, "_self") replaced the page with a refusal's JSON.
    const actor = userEvent.setup();
    window.history.replaceState({}, "", "/audit?q=previous-keyword");
    const exported = new Response("a,b\n", { status: 200, headers: { "content-type": "text/csv", "x-audit-export-truncated": "false" } });
    vi.mocked(api.get).mockResolvedValue(auditResponse);
    vi.mocked(apiRequest).mockResolvedValue(exported);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const createUrl = vi.fn(() => "blob:audit");
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = vi.fn();
    try {
      render(<AuditLogClient />);
      await screen.findByText("删除服务器");
      await actor.click(screen.getByRole("button", { name: "清除" }));
      await actor.click(screen.getByRole("button", { name: "导出 CSV" }));
      await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(1));
      const exportCall = vi.mocked(apiRequest).mock.calls.find(([url]) => String(url).startsWith("/api/audit/export"))!;
      expect(String(exportCall[0])).not.toContain("search=");
      expect(exportCall[1]).toMatchObject({ method: "GET", raw: true });
      expect(open).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
      open.mockRestore();
      window.history.replaceState({}, "", "/");
    }
  });

  it("exposes labelled mobile sort field and direction controls backed by URL state", async () => {
    const actor = userEvent.setup();
    window.history.replaceState({}, "", "/audit?page=3");
    vi.mocked(api.get).mockResolvedValue(auditResponse);
    try {
      render(<AuditLogClient />);
      await screen.findAllByText("删除服务器");
      await actor.selectOptions(screen.getByLabelText("排序字段"), "actor");
      await waitFor(() => expect(String(vi.mocked(api.get).mock.calls.at(-1)?.[0])).toContain("sort=actor"));
      expect(String(vi.mocked(api.get).mock.calls.at(-1)?.[0])).toContain("page=1");

      await actor.selectOptions(screen.getByLabelText("排序方向"), "asc");
      await waitFor(() => expect(String(vi.mocked(api.get).mock.calls.at(-1)?.[0])).toContain("direction=asc"));
      expect(window.location.search).toContain("dir=asc");
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });
});

