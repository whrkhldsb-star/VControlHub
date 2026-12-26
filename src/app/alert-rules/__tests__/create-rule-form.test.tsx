import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import type { AlertRule } from "../alert-rule-types";
import { CreateRuleForm } from "../create-rule-form";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/alert-rules" }));

const rule: AlertRule = {
  id: "rule_1", name: "Disk forecast", metric: "cpu_usage", operator: "gte", threshold: 90, durationSeconds: 0, serverIds: [], excludedServerIds: [],
  notifyChannels: ["in_app", "email"], webhookConfigured: false, playbookIds: [], cooldownMinutes: 30, escalationMinutes: 30,
  onCallUserIds: [], silenceWindows: [], enabled: true, lastTriggeredAt: null, createdAt: "2026-01-01T00:00:00.000Z",
};

describe("CreateRuleForm", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.patch).mockReset();
    // The on-call directory: not readable for this account, the form falls back to the text area.
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (String(input).startsWith("/api/users")) throw Object.assign(new Error("forbidden"), { status: 403 });
      return {};
    });
  });

  it("keeps a pending save from closing a later draft or taking further edits", async () => {
    const save = Promise.withResolvers<unknown>();
    vi.mocked(api.post).mockReturnValueOnce(save.promise);
    const onClose = vi.fn();
    render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={onClose} />);
    const name = screen.getByLabelText("规则名称");
    fireEvent.change(name, { target: { value: "test" } });
    await userEvent.click(screen.getByRole("button", { name: "创建规则" }));
    expect(api.post).toHaveBeenCalledOnce();
    expect(name).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    save.resolve({});
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("keeps the form editable with the same draft after a failed save", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error("offline"));
    const onClose = vi.fn();
    render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={onClose} />);
    const name = screen.getByLabelText("规则名称");
    fireEvent.change(name, { target: { value: "test" } });
    await userEvent.click(screen.getByRole("button", { name: "创建规则" }));
    expect(await screen.findByText("offline")).toBeVisible();
    expect(name).toBeEnabled();
    expect(name).toHaveValue("test");
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([true, false])("requires the Webhook URL only without a stored one (configured: %s)", async (configured) => {
    render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()}
      initialRule={configured ? { ...rule, notifyChannels: ["webhook"], webhookConfigured: true } : undefined} />);
    if (!configured) await userEvent.click(screen.getByRole("checkbox", { name: "Webhook" }));
    const url = await screen.findByRole("textbox", { name: /Webhook/ });
    expect(url.hasAttribute("required")).toBe(!configured);
  });

  describe("S4-P2-4: capacity-forecast metrics", () => {
    it("switches to “at most 14 days” when a capacity metric is chosen, and back for a usage metric", async () => {
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} />);
      const metric = screen.getByLabelText("监控指标");
      const operator = () => screen.getByLabelText("比较方式");
      expect(operator()).toHaveValue("gte");
      expect(screen.getByLabelText("阈值")).toHaveValue(85);

      fireEvent.change(metric, { target: { value: "capacity_disk_days" } });
      expect(operator()).toHaveValue("lte");
      // The unit is in the label: the number is days, not a percentage.
      expect(screen.getByLabelText("阈值（天）")).toHaveValue(14);
      expect(screen.getByText(/剩余天数越少越紧急/)).toBeInTheDocument();
      expect(screen.queryByTestId("capacity-operator-warning")).not.toBeInTheDocument();

      // Between two capacity metrics the operator's own choice is kept.
      fireEvent.change(screen.getByLabelText("阈值（天）"), { target: { value: "30" } });
      // Leaving the field for the metric list: the number field shows the value in effect again.
      fireEvent.blur(screen.getByLabelText("阈值（天）"));
      fireEvent.change(metric, { target: { value: "capacity_mem_days" } });
      expect(screen.getByLabelText("阈值（天）")).toHaveValue(30);

      fireEvent.change(metric, { target: { value: "mem_usage" } });
      expect(operator()).toHaveValue("gte");
      expect(screen.getByLabelText("阈值")).toHaveValue(85);
    });

    it("warns when a capacity rule would fire while plenty of days remain", () => {
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} />);
      fireEvent.change(screen.getByLabelText("监控指标"), { target: { value: "capacity_cpu_days" } });
      fireEvent.change(screen.getByLabelText("比较方式"), { target: { value: "gte" } });
      expect(screen.getByTestId("capacity-operator-warning")).toHaveTextContent("容量预测请改用“小于”或“小于等于”");
      fireEvent.change(screen.getByLabelText("比较方式"), { target: { value: "lt" } });
      expect(screen.queryByTestId("capacity-operator-warning")).not.toBeInTheDocument();
    });

    it("creates the capacity rule with the direction that alarms", async () => {
      const onClose = vi.fn();
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={onClose} />);
      await userEvent.type(screen.getByLabelText("规则名称"), "磁盘将满");
      fireEvent.change(screen.getByLabelText("监控指标"), { target: { value: "capacity_disk_days" } });
      await userEvent.click(screen.getByRole("button", { name: "创建规则" }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ metric: "capacity_disk_days", operator: "lte", threshold: 14 });
    });

    it("keeps what an existing capacity rule says, and warns if it is inverted", () => {
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} initialRule={{ ...rule, metric: "capacity_disk_days", operator: "gte", threshold: 85, notifyChannels: ["in_app"] }} />);
      expect(screen.getByLabelText("比较方式")).toHaveValue("gte");
      expect(screen.getByLabelText("阈值（天）")).toHaveValue(85);
      expect(screen.getByTestId("capacity-operator-warning")).toBeInTheDocument();
    });
  });

  describe("servers a rule leaves out", () => {
    const servers = [{ id: "s1", name: "web" }, { id: "s2", name: "build" }, { id: "s3", name: "db" }]
      .map(server => ({ ...server, teamId: "a" }));
    const saved = () => vi.mocked(api.patch).mock.calls.at(-1)?.[1];

    it("leaves one out of a rule for all of them, and takes it back", async () => {
      const user = userEvent.setup();
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={servers} playbooks={[]} onClose={vi.fn()} initialRule={{ ...rule, excludedServerIds: ["s3", "gone-since"] }} />);
      // The one that is left out can be watched again; a server that no longer exists is not offered, and not lost either.
      expect(screen.getByRole("button", { name: "重新监视 db" })).toBeVisible();
      const choose = screen.getByRole("combobox", { name: "选择不监视的服务器…" });
      expect(within(choose).getAllByRole("option").map((option) => option.textContent)).toEqual(["选择不监视的服务器…", "web", "build"]);
      await user.selectOptions(choose, "build");
      await user.click(screen.getByRole("button", { name: "重新监视 db" }));
      await user.click(screen.getByRole("button", { name: "保存修改" }));
      await waitFor(() => expect(saved()).toMatchObject({ serverIds: [], excludedServerIds: ["gone-since", "s2"] }));
    });

    it("names servers instead: then none is left out", async () => {
      const user = userEvent.setup();
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={servers} playbooks={[]} onClose={vi.fn()} initialRule={{ ...rule, excludedServerIds: ["s3"] }} />);
      await user.click(screen.getByRole("button", { name: "web" }));
      expect(screen.queryByRole("combobox", { name: "选择不监视的服务器…" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "保存修改" }));
      await waitFor(() => expect(saved()).toMatchObject({ serverIds: ["s1"], excludedServerIds: [] }));
    });
  });

  it("asks for no comparison when it watches services, says where they are marked, and starts the next metric at its own threshold", async () => {
    vi.mocked(api.post).mockResolvedValue({ rule: {} });
    render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} />);
    const metric = screen.getByLabelText("监控指标");
    fireEvent.change(metric, { target: { value: "service_down" } });
    expect(screen.queryByLabelText("比较方式")).toBeNull();
    expect(screen.queryByLabelText("阈值")).toBeNull();
    expect(screen.getByText(/选“关注：停止时提醒我”/)).toBeInTheDocument();
    fireEvent.change(metric, { target: { value: "cpu_usage" } });
    expect(screen.getByLabelText("阈值")).toHaveValue(85);

    fireEvent.change(metric, { target: { value: "service_down" } });
    fireEvent.change(screen.getByLabelText(/规则名称/), { target: { value: "Bots" } });
    fireEvent.submit(metric.closest("form")!);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/alert-rules", expect.objectContaining({ metric: "service_down", operator: "gte", threshold: 1, durationSeconds: 0 })));
  });

  it("starts a new rule at the platform's escalation window, and an edited one at its own", async () => {
    const onClose = vi.fn();
    const { unmount } = render(<CreateRuleForm defaultEscalationMinutes={45} servers={[]} playbooks={[]} onClose={onClose} />);
    expect(screen.getByLabelText("升级时限（分钟）")).toHaveValue(45);
    await userEvent.type(screen.getByLabelText("规则名称"), "CPU");
    await userEvent.click(screen.getByRole("button", { name: "创建规则" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ escalationMinutes: 45 });
    unmount();
    render(<CreateRuleForm defaultEscalationMinutes={45} servers={[]} playbooks={[]} onClose={vi.fn()} initialRule={{ ...rule, escalationMinutes: 20 }} />);
    expect(screen.getByLabelText("升级时限（分钟）")).toHaveValue(20);
  });

  describe("platform-only channels (email, Telegram)", () => {
    it("offers them to a platform administrator", () => {
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} />);
      expect(screen.getByRole("checkbox", { name: "邮件" })).toBeEnabled();
      expect(screen.getByRole("checkbox", { name: "Telegram" })).toBeEnabled();
    });

    it("does not offer a customer channels the server refuses", () => {
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={vi.fn()} canUsePlatformChannels={false} />);
      expect(screen.queryByRole("checkbox", { name: "邮件" })).not.toBeInTheDocument();
      expect(screen.queryByRole("checkbox", { name: "Telegram" })).not.toBeInTheDocument();
      expect(screen.getByRole("checkbox", { name: "站内通知" })).toBeChecked();
      expect(screen.getByRole("checkbox", { name: "Webhook" })).toBeInTheDocument();
      expect(screen.getByText(/只有平台管理员可以为规则选择/)).toBeInTheDocument();
    });

    it("shows a customer the channel an administrator enabled, and says it cannot be saved with it", async () => {
      const onClose = vi.fn();
      render(<CreateRuleForm defaultEscalationMinutes={30} servers={[]} playbooks={[]} onClose={onClose} canUsePlatformChannels={false} initialRule={rule} />);
      const email = screen.getByRole("checkbox", { name: "邮件" });
      // Not dropped behind the customer's back: it is on the rule, and shown.
      expect(email).toBeChecked();
      expect(screen.queryByRole("checkbox", { name: "Telegram" })).not.toBeInTheDocument();
      expect(screen.getByTestId("platform-channels-warning")).toHaveTextContent("这条规则的邮件渠道由平台管理员开通");

      await userEvent.click(email);
      expect(email).not.toBeChecked();
      // Taken off, it cannot be put back by a customer.
      expect(email).toBeDisabled();
      expect(screen.queryByTestId("platform-channels-warning")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "保存修改" }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toMatchObject({ id: "rule_1", notifyChannels: ["in_app"] });
    });
  });
});
