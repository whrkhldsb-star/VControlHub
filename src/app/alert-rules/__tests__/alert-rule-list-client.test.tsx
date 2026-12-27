import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "@/components/toast-provider";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";
import { AlertRuleListClient } from "../alert-rule-list-client";

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));
vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn(async () => ({ userId: "admin", role: "admin", permissions: ["notification:manage"] })),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn(() => true),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/alert-rules",
}));
vi.mock("@/lib/alert/service", () => ({
  listAlertRules: vi.fn(async () => [{
    id: "rule1",
    name: "Webhook rule",
    metric: "cpu_usage",
    operator: "gte",
    threshold: 90,
    durationSeconds: 0,
    serverIds: [], excludedServerIds: [],
    notifyChannels: ["webhook"],
    webhookUrl: "https://hooks.example.com/path/secret-token",
    cooldownMinutes: 10,
    silenceWindows: ["22:00-08:00"],
    enabled: true,
    lastTriggeredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  }]),
  listPlatformRulesBehind: vi.fn(async () => []),
  listAlertRuleOptions: vi.fn(async () => ({ servers: [], playbooks: [] })),
  ensureDefaultAlertRules: vi.fn(async () => ({ created: 0, skipped: true })),
}));
vi.mock("@/lib/i18n/translations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n/translations")>();
  return {
    ...actual,
    getServerLocale: vi.fn(async () => "zh" as const),
  };
});

import AlertRulesPage from "../page";
import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";

const header = { title: "告警规则" };

async function ruleAction(user: ReturnType<typeof userEvent.setup>, rule: string, name: string) {
  await user.click(screen.getByRole("button", { name: `${rule} 的更多操作` }));
  return screen.getByRole("menuitem", { name });
}

function wrap(ui: React.ReactElement) {
  return (
    <I18nProvider initialLocale="zh">
      <ToastProvider>{ui}</ToastProvider>
    </I18nProvider>
  );
}

describe("alert rules client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockImplementation(async url => {
      if (url.startsWith("/api/alert-incidents")) return { incidents: [] };
      if (url === "/api/alert-rules") return { rules: [] };
      return {};
    });
  });

  it("submits new alert rules to the API instead of only closing the form", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ rules: [] });

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[]} servers={[]} canManage={true} />));

    // Prefer toolbar create button when empty-state also has a CTA.
    const createButtons = screen.getAllByRole("button", { name: "创建告警规则" });
    await user.click(createButtons[0]!);
    await user.type(screen.getByLabelText("规则名称"), "CPU 过载告警");
    await user.clear(screen.getByLabelText("阈值"));
    await user.type(screen.getByLabelText("阈值"), "91");
    await user.type(screen.getByLabelText("静默期"), "22:00-08:00");
    await user.click(screen.getByRole("button", { name: "创建规则" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/alert-rules",
      {
        name: "CPU 过载告警",
        metric: "cpu_usage",
        operator: "gte",
        threshold: 91,
        durationSeconds: 0,
        serverIds: [], excludedServerIds: [],
        playbookIds: [],
        notifyChannels: ["in_app"],
        cooldownMinutes: 30,
        escalationMinutes: 30,
        onCallUserIds: [],
        silenceWindows: ["22:00-08:00"],
        webhookUrl: undefined,
      },
    ));
  });

  it("does not render full webhook URLs from serialized rule metadata", () => {
    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30}
      rules={[{
        id: "rule1",
        name: "Webhook rule",
        metric: "cpu_usage",
        operator: "gte",
        threshold: 90,
        durationSeconds: 0,
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["webhook"],
        webhookConfigured: true,
        cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
        enabled: true,
        lastTriggeredAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }]}
      servers={[]}
      canManage={true}
    />));

    expect(screen.getByText("Webhook rule")).toBeInTheDocument();
    // The channel's own tag is enough: a second one saying that the address is set only repeated it.
    expect(screen.getAllByText("Webhook")).toHaveLength(1);
    expect(screen.queryByText("Webhook 未设地址")).not.toBeInTheDocument();
    expect(screen.queryByText(/secret-token/)).not.toBeInTheDocument();
  });

  it("warns about a webhook channel that has no address", () => {
    const rule = {
      id: "rule1", name: "Load", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 0, serverIds: [], excludedServerIds: [], cooldownMinutes: 10,
      playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [], enabled: true, lastTriggeredAt: null, createdAt: "2026-01-01T00:00:00.000Z",
    };
    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} servers={[]} canManage={true} rules={[
      { ...rule, notifyChannels: ["webhook"], webhookConfigured: false },
      { ...rule, id: "rule2", name: "Memory", notifyChannels: ["in_app"], webhookConfigured: false },
    ]} />));
    expect(screen.getAllByText("Webhook 未设地址")).toHaveLength(1);
  });

  it("states the condition in words set apart by the layout, with Chinese punctuation", () => {
    // The parts were joined by spaces kept inside the entries: "当 CPU 使用率 大于等于 90% 持续 300s (全部节点)".
    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30}
      rules={[{
        id: "rule1", name: "Sustained load", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 300,
        serverIds: ["s1", "s2"], excludedServerIds: [], notifyChannels: ["in_app"], webhookConfigured: false,
        cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
        enabled: true, lastTriggeredAt: null, createdAt: "2026-01-01T00:00:00.000Z",
      }]}
      servers={[]}
      canManage={true}
    />));
    const condition = screen.getByText("持续 300 秒").closest("p")!;
    expect([...condition.children].map((part) => part.textContent)).toEqual(["当", "CPU 使用率", "大于等于", "90%", "持续 300 秒", "（2 台服务器）"]);
    // No part begins or ends with a space of its own.
    expect([...condition.children].every((part) => part.textContent === part.textContent!.trim())).toBe(true);
  });

  it("edits a rule that has a webhook without asking for its address again, and names the button for what it does", async () => {
    // The address is not on the page, so the form cannot send it back: every edit of such a rule was refused
    // for a missing address, and the form — whose button read "创建规则" — did not say why.
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ rules: [] });
    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30}
      rules={[{
        id: "rule1", name: "Webhook rule", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 0, serverIds: [], excludedServerIds: [],
        notifyChannels: ["webhook"], webhookConfigured: true, cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30,
        onCallUserIds: [], silenceWindows: [], enabled: true, lastTriggeredAt: null, createdAt: "2026-01-01T00:00:00.000Z",
      }]}
      servers={[]}
      canManage={true}
    />));

    await user.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByText(/留空则继续使用它/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "创建规则" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", expect.anything()));
    const sent = vi.mocked(api.patch).mock.calls[0]?.[1] as { webhookUrl?: string };
    expect(sent).toMatchObject({ id: "rule1", notifyChannels: ["webhook"] });
    expect(sent.webhookUrl).toBeUndefined();
  });

  it("redacts webhook URLs before passing server-rendered rules to the client", async () => {
      // The page takes no required props: `?incident=` only picks which incident the list opens on.
    const page = await AlertRulesPage({});
    render(wrap(page));

    await waitFor(() => expect(screen.getByText("Webhook rule")).toBeInTheDocument());
    expect(screen.queryByText(/secret-token/)).not.toBeInTheDocument();
  });

  it("[B4] offers the switch to all customers where it says the platform's rules are listed there", async () => {
    const user = userEvent.setup();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    vi.mocked(api.post).mockResolvedValueOnce({ success: true });
    const platformRule = {
      id: "platform-rule", name: "CPU 使用率过高", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 0,
      serverIds: [], excludedServerIds: [], notifyChannels: ["in_app"], webhookConfigured: false, cooldownMinutes: 10,
      playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [], enabled: true, lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    render(wrap(
      <SessionGateProvider value={gateFromRoles(["admin"], undefined, "team-own")}>
        <AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[]} platformRules={[platformRule]} servers={[]} canManage={true} />
      </SessionGateProvider>,
    ));
    expect(screen.getByText(/1 条平台规则对所有客户的服务器生效/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "切换到全部客户" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(api.post).toHaveBeenCalledWith("/api/teams/switch", { teamId: null });
    vi.unstubAllGlobals();
  });

  it("surfaces alert rule toggle failures and keeps the rule unchanged", async () => {
    const user = userEvent.setup();

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[{
      id: "rule1",
      name: "CPU overload",
      metric: "cpu_usage",
      operator: "gte",
      threshold: 90,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["in_app"],
      webhookConfigured: false,
      cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }]} servers={[]} canManage={true} />));

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    vi.mocked(api.patch).mockImplementationOnce(async () => {
      throw new Error("告警规则更新失败");
    });

    await user.click(await ruleAction(user, "CPU overload", "暂停"));

    expect(await screen.findByRole("alert")).toHaveTextContent("告警规则更新失败");
    expect(screen.getByText("CPU overload")).toBeInTheDocument();
    expect(await ruleAction(user, "CPU overload", "暂停")).toBeEnabled();
  });

  it("uses an in-app confirmation before deleting an alert rule", async () => {
    const user = userEvent.setup();
    const nativeConfirm = vi.spyOn(window, "confirm");
    vi.mocked(api.get).mockResolvedValueOnce({ rules: [] });

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[{
      id: "rule1",
      name: "Disk full",
      metric: "disk_usage",
      operator: "gte",
      threshold: 95,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["in_app"],
      webhookConfigured: false,
      cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }]} servers={[]} canManage={true} />));

    await user.click(await ruleAction(user, "Disk full", "删除"));

    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "删除告警规则" })).toHaveTextContent("Disk full");
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "删除告警规则" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(await ruleAction(user, "Disk full", "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/alert-rules?id=rule1"));
  });

  it("surfaces alert rule delete failures and keeps the rule visible", async () => {
    const user = userEvent.setup();

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[{
      id: "rule1",
      name: "Disk full",
      metric: "disk_usage",
      operator: "gte",
      threshold: 95,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["in_app"],
      webhookConfigured: false,
      cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }]} servers={[]} canManage={true} />));

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    vi.mocked(api.delete).mockImplementationOnce(async () => {
      throw new Error("告警规则删除失败");
    });

    await user.click(await ruleAction(user, "Disk full", "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    // Said in the dialog that asked, once: on the page it sat behind that dialog.
    const dialog = screen.getByRole("dialog", { name: "删除告警规则" });
    expect(await within(dialog).findByText("告警规则删除失败")).toBeVisible();
    expect(screen.getAllByText("告警规则删除失败")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "确认删除" })).toBeEnabled();
    expect(screen.getAllByText("Disk full").length).toBeGreaterThan(0);

    // Cancelled: the failure of a deletion that was given up does not stay on the page or reappear in the next dialog.
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByText("告警规则删除失败")).toBeNull();
    await user.click(await ruleAction(user, "Disk full", "删除"));
    expect(within(screen.getByRole("dialog", { name: "删除告警规则" })).queryByText("告警规则删除失败")).toBeNull();
  });

  it("surfaces immediate alert check failures", async () => {
    const user = userEvent.setup();

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[]} servers={[]} canManage={true} />));

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    vi.mocked(api.put).mockImplementationOnce(async () => {
      throw new Error("检测任务启动失败");
    });

    await user.click(screen.getByRole("button", { name: "立即检测" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("检测任务启动失败");
    expect(screen.getByRole("button", { name: "立即检测" })).toBeEnabled();
  });

  it("can send a test alert for a configured rule and display delivery results", async () => {
    const user = userEvent.setup();

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[{
      id: "rule1",
      name: "Webhook rule",
      metric: "cpu_usage",
      operator: "gte",
      threshold: 90,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["webhook"],
      webhookConfigured: true,
      cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }]} servers={[]} canManage={true} />));

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    vi.mocked(api.patch).mockImplementationOnce(async () => ({
      deliveries: [
        { channel: "webhook", status: "sent", message: "Webhook 测试请求已发送" },
        { channel: "in_app", status: "sent", message: "已写入通知中心" },
      ],
      outcome: "sent",
    }));

    await user.click(await ruleAction(user, "Webhook rule", "测试发送"));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { testId: "rule1" }));
    expect(await screen.findByText("测试发送结果：Webhook rule")).toBeInTheDocument();
    expect(screen.getByText("Webhook 测试请求已发送")).toBeInTheDocument();
    // Each delivery is named by its channel's name, not its code ("IN_APP" in capitals).
    expect(screen.getByText("已写入通知中心").closest("li")).toHaveTextContent(/^站内通知/);
  });

  it("surfaces alert test-send failures", async () => {
    const user = userEvent.setup();

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[{
      id: "rule1",
      name: "Webhook rule",
      metric: "cpu_usage",
      operator: "gte",
      threshold: 90,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["webhook"],
      webhookConfigured: true,
      cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [], silenceWindows: [],
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }]} servers={[]} canManage={true} />));

    await waitFor(() => expect(api.get).toHaveBeenCalled());
    vi.mocked(api.patch).mockImplementationOnce(async () => {
      throw new Error("Webhook 不可达");
    });

    await user.click(await ruleAction(user, "Webhook rule", "测试发送"));

    expect(await screen.findByRole("alert")).toHaveTextContent("Webhook 不可达");
    expect(await ruleAction(user, "Webhook rule", "测试发送")).toBeEnabled();
  });

  describe("a server a rule leaves out", () => {
    const servers = [{ id: "s1", name: "web" }, { id: "s2", name: "build" }, { id: "s3", name: "db" }, { id: "s4", name: "mail" }]
      .map(server => ({ ...server, teamId: "a" }));
    const rule = {
      id: "rule1", name: "CPU", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 0, serverIds: [] as string[], excludedServerIds: [] as string[],
      notifyChannels: ["in_app", "email"], webhookConfigured: false, cooldownMinutes: 10, playbookIds: [], escalationMinutes: 30, onCallUserIds: [],
      silenceWindows: [], enabled: true, lastTriggeredAt: null, createdAt: "2026-01-01T00:00:00.000Z",
    };
    const incident = {
      id: "i1", ruleId: "rule1", ruleName: "CPU", serverId: "s2", serverName: "build", metric: "cpu_usage", status: "OPEN", level: 1, title: "t", message: "m",
      value: 97, threshold: 90, operator: "gte", acknowledgedAt: null, acknowledgedBy: null, escalatedAt: null, createdAt: "2026-11-01T00:00:00.000Z",
    };
    const page = (props: Partial<React.ComponentProps<typeof AlertRuleListClient>> = {}) =>
      render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={[rule]} servers={servers} canManage {...props} />));
    const answer = (rules: unknown[] = [rule]) => vi.mocked(api.get).mockImplementation(async (url) => String(url).startsWith("/api/alert-incidents") ? { incidents: [incident] } : { rules });

    it.each(["a", null])("limits editor choices to the owner of an existing rule (%s)", async teamId => {
      const user = userEvent.setup();
      page({
        rules: [{ ...rule, teamId }],
        servers: [...servers, { id: "s5", name: "foreign-host", teamId: "b" }],
        playbooks: ["a", "b"].map(id => ({ id, name: "playbook-" + id, teamId: id, enabled: true })),
      });
      await user.click(screen.getByRole("button", { name: "编辑" }));
      expect(screen.getByRole("button", { name: "web" })).toBeVisible();
      expect(screen.getByRole("button", { name: "playbook-a" })).toBeVisible();
      expect(Boolean(screen.queryByRole("button", { name: "foreign-host" }))).toBe(teamId === null);
      expect(Boolean(screen.queryByRole("button", { name: "playbook-b" }))).toBe(teamId === null);
    });

    it("is named on the rule while there are few, and counted beyond that or where names may not be read", () => {
      const coverage = (excludedServerIds: string[], known = servers) => {
        const { unmount } = page({ rules: [{ ...rule, excludedServerIds }], servers: known });
        const text = screen.getByText(/^（全部服务器/).textContent;
        unmount();
        return text;
      };
      expect(coverage([])).toBe("（全部服务器）");
      expect(coverage(["s2", "s3"])).toBe("（全部服务器，除了 build、db）");
      expect(coverage(["s1", "s2", "s3", "s4"])).toBe("（全部服务器，除了 4 台）");
      expect(coverage(["s2"], [])).toBe("（全部服务器，除了 1 台）");
      expect(coverage(["gone-since"])).toBe("（全部服务器）");
    });

    it("is chosen on its incident, which asks first and says what stays watched", async () => {
      const user = userEvent.setup();
      answer();
      page();
      await screen.findByRole("heading", { name: "build · CPU 使用率" });
      await user.click(await ruleAction(user, "build · CPU 使用率 · CPU", "这条规则不再监视 build"));
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("不再监视 build？");
      expect(dialog).toHaveTextContent("“CPU”继续监视其余服务器，不再检查它");
      expect(dialog).not.toHaveTextContent("平台管理员");
      vi.mocked(api.patch).mockResolvedValueOnce({ paused: false });
      answer([{ ...rule, excludedServerIds: ["s2"] }]);
      await user.click(within(dialog).getByRole("button", { name: "不再监视" }));
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { id: "rule1", leaveOutServerId: "s2" }));
      expect(await screen.findByText("“CPU”不再监视 build")).toBeInTheDocument();
      expect(await screen.findByText("（全部服务器，除了 build）")).toBeInTheDocument();
      // The rule no longer watches it: there is nothing left to choose.
      expect(screen.queryByRole("button", { name: "build · CPU 使用率 · CPU 的更多操作" })).not.toBeInTheDocument();
    });

    it("is offered for a platform's rule while a customer is selected, whose own rules do not list it", async () => {
      const user = userEvent.setup();
      answer([]);
      page({ rules: [], platformRules: [rule] });
      await screen.findByRole("heading", { name: "build · CPU 使用率" });
      await user.click(await ruleAction(user, "build · CPU 使用率 · CPU", "这条规则不再监视 build"));
      vi.mocked(api.patch).mockResolvedValueOnce({ paused: false });
      await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "不再监视" }));
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/alert-rules", { id: "rule1", leaveOutServerId: "s2" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "build · CPU 使用率 · CPU 的更多操作" })).not.toBeInTheDocument());
    });

    it("pauses a rule for that server alone, tells a customer which channels then wait, and is not offered beside an open form", async () => {
      const user = userEvent.setup();
      answer();
      const alone = page({ rules: [{ ...rule, serverIds: ["s2"] }] });
      await screen.findByRole("heading", { name: "build · CPU 使用率" });
      await user.click(await ruleAction(user, "build · CPU 使用率 · CPU", "这条规则不再监视 build"));
      expect(screen.getByRole("dialog")).toHaveTextContent("“CPU”只监视这一台，因此会暂停这条规则");
      expect(within(screen.getByRole("dialog")).getByRole("button", { name: "暂停规则" })).toBeEnabled();
      alone.unmount();

      page({ canUsePlatformChannels: false });
      await screen.findByRole("heading", { name: "build · CPU 使用率" });
      await user.click(await ruleAction(user, "build · CPU 使用率 · CPU", "这条规则不再监视 build"));
      expect(screen.getByRole("dialog")).toHaveTextContent("邮件渠道由平台管理员开通：修改规则后会暂停发送");
      await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
      await user.click(screen.getByRole("button", { name: "编辑" }));
      expect(screen.queryByRole("button", { name: "build · CPU 使用率 · CPU 的更多操作" })).not.toBeInTheDocument();
    });
  });

  it("filters and paginates large rule sets without offering starter-rule creation on an empty search", async () => {
    const user = userEvent.setup();
    const manyRules = Array.from({ length: 20 }, (_, i) => ({
      id: `rule_${i}`,
      name: `Rule #${i}`,
      metric: i === 19 ? "disk_usage" : "cpu_usage",
      operator: "gte" as const,
      threshold: 90,
      durationSeconds: 0,
      serverIds: [], excludedServerIds: [],
      notifyChannels: ["in_app"],
      webhookConfigured: false,
      cooldownMinutes: 10,
      playbookIds: [],
      escalationMinutes: 30,
      onCallUserIds: [],
      silenceWindows: [],
      enabled: i % 2 === 0,
      lastTriggeredAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));

    render(wrap(<AlertRuleListClient header={header} defaultEscalationMinutes={30} rules={manyRules} servers={[]} canManage />));
    expect(screen.getByText("Rule #0")).toBeInTheDocument();
    expect(screen.queryByText("Rule #19")).not.toBeInTheDocument();

    const finder = screen.getByLabelText("按名称、指标或状态查找规则");
    await user.type(finder, "Rule #19");
    expect(screen.getByText("Rule #19")).toBeInTheDocument();
    expect(screen.queryByText("Rule #0")).not.toBeInTheDocument();

    await user.clear(finder);
    await user.type(finder, "nonexistent-rule-xyz");
    expect(screen.getByText("没有匹配结果")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /默认|starter/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.getByText("Rule #0")).toBeInTheDocument();
  });
});
