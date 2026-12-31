import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { describe, expect, it, vi } from "vitest";

import { DeploymentLaunchForm } from "../deployment-launch-form";
import { api } from "@/lib/http/api-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }) }));

const { loadTargets } = vi.hoisted(() => ({ loadTargets: vi.fn() }));
vi.mock("@/components/command/inventory-actions", () => ({ loadServerOperationTargets: loadTargets }));

const servers = [
  { id: "srv_1", name: "香港 VPS", host: "hk.example.test", username: "root" },
];

const templates = [
  { id: "tmpl_1", name: "无变量部署", description: null, command: "systemctl restart nginx", variables: [] },
  { id: "tmpl_2", name: "版本部署", description: "部署指定版本", command: "deploy {{app}} --version {{version}}", variables: ["app", "version"] },
];

describe("DeploymentLaunchForm", () => {
  it.each([true, false])("offers one-off dispatch in the zero-template state only with permission (%s)", canCreateCommand => {
    render(<DeploymentLaunchForm templates={[]} canCreateCommand={canCreateCommand} />, { locale: "en" });
    const link = screen.queryByRole("link", { name: "Run a one-off command" });
    if (canCreateCommand) expect(link).toHaveAttribute("href", "/commands"); else expect(link).toBeNull();
  });
  it("renders variable inputs for the selected deployment template", async () => {
    loadTargets.mockResolvedValue({ rows: servers, total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    render(<DeploymentLaunchForm templates={templates} />);

    expect(screen.getByText("该模板没有变量，可直接选择目标服务器提交。")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("部署模板"), { target: { value: "tmpl_2" } });

    expect(screen.getByLabelText("app")).toHaveAttribute("name", "variables.app");
    expect(screen.getByLabelText("version")).toHaveAttribute("name", "variables.version");
    expect(screen.getByText("部署指定版本")).toBeInTheDocument();
    expect(screen.getByText("deploy {{app}} --version {{version}}")).toBeInTheDocument();
    const serverList = screen.getByText("目标服务器").closest("div")?.parentElement;
    expect(serverList).toBeTruthy();
    expect(await within(serverList as HTMLElement).findByText(/香港 VPS/)).toBeInTheDocument();
    expect(serverList).toHaveTextContent("提交前可预览命令和目标。选择多台服务器后，可先在一台上验证，并设置失败后停止派发。");
  });

  it("shows an actionable empty state when there are no enabled VPS targets", async () => {
    loadTargets.mockResolvedValue({ rows: [], total: 0, enabledCount: 0, page: 1, pageSize: 24 });
    render(<DeploymentLaunchForm templates={templates} />);

    expect(await screen.findByText("暂无可用服务器，不能发起部署。")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "去添加服务器" })).toHaveAttribute("href", "/servers");
    expect(screen.queryByRole("button", { name: "提交部署审批" })).not.toBeInTheDocument();
  });

  it("can reach readable templates after a page of hidden command bodies", async () => {
    loadTargets.mockResolvedValue({ rows: servers.map(row => ({ ...row, available: true })), total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    vi.mocked(api.get).mockResolvedValueOnce({ templates: [templates[1]], nextCursor: null });
    render(<DeploymentLaunchForm templates={[{ ...templates[0]!, bodyHidden: true }]} nextCursor="t200" />);
    expect(screen.queryByRole("option", { name: "无变量部署" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载更多部署模板" }));
    expect(await screen.findByRole("option", { name: "版本部署" })).toBeInTheDocument();
  });

  it("loads template 201 without resetting the selected template, variables, reason or targets", async () => {
    loadTargets.mockResolvedValue({ rows: servers.map(row => ({ ...row, available: true })), total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    const first = Array.from({ length: 200 }, (_, i) => ({ ...templates[1]!, id: `t${i + 1}`, name: `Template ${i + 1}` }));
    vi.mocked(api.get).mockResolvedValueOnce({ templates: [{ ...templates[0], id: "t201", name: "Template 201" }], nextCursor: null });
    render(<DeploymentLaunchForm templates={first} nextCursor="t200" />);
    const picker = screen.getByLabelText("部署模板");
    fireEvent.change(picker, { target: { value: "t2" } });
    fireEvent.change(screen.getByLabelText("app"), { target: { value: "demo" } });
    const reason = screen.getByRole("textbox", { name: /原因|说明/ });
    fireEvent.change(reason, { target: { value: "scheduled update" } });
    const target = await screen.findByRole("checkbox", { name: /香港 VPS/ });
    fireEvent.click(target);
    fireEvent.click(screen.getByRole("button", { name: "加载更多部署模板" }));
    expect(await screen.findByRole("option", { name: "Template 201" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多部署模板" })).not.toBeInTheDocument();
    expect(picker).toHaveValue("t2");
    expect(screen.getByLabelText("app")).toHaveValue("demo");
    expect(reason).toHaveValue("scheduled update");
    fireEvent.change(picker, { target: { value: "t201" } });
    expect(picker).toHaveValue("t201");
    expect(target).toBeChecked();
  });

  it.each([
    { reviewing: false, present: true }, { reviewing: true, present: true },
    { reviewing: false, present: false }, { reviewing: true, present: false },
  ])("revalidates template 201 on live refresh (review open: $reviewing, still visible: $present)", async ({ reviewing, present }) => {
    loadTargets.mockResolvedValue({ rows: servers.map(row => ({ ...row, available: true })), total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    const first = Array.from({ length: 200 }, (_, i) => ({ ...templates[0]!, id: `t${i + 1}`, name: `Template ${i + 1}` }));
    const chosen = { ...first[0]!, id: "t201", name: "Template 201" };
    const fresh = { ...chosen, name: "Renamed template 201" };
    let resolveLookup!: (result: { template: typeof chosen | null }) => void;
    const lookup = new Promise(resolve => { resolveLookup = resolve; });
    const previews: string[] = [], launches: string[] = [];
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url === "/api/deployments?view=templates&after=t200") return { templates: [chosen], nextCursor: null };
      if (url === "/api/deployments?view=template&id=t201") return lookup;
    });
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      const { templateId: id } = typeof body === "string" ? JSON.parse(body) : body as { templateId: string };
      if (url === "/api/deployments/preview") {
        previews.push(id);
        return { preview: { previewVersion: "checked", riskLevel: "low", riskReasons: [], reason: "policy_never", requiresApproval: false, targets: [], targetCount: 1, hasRollbackCommand: true } };
      }
      launches.push(id);
      return { deployment: { id: "dep" } };
    });
    const form = (rows: typeof first) => <DeploymentLaunchForm templates={rows} nextCursor="t200" />;
    const { rerender } = render(form(first), { locale: "en" });
    const picker = screen.getByRole("combobox", { name: "Deployment template" });
    expect(screen.getByText(/Preview the command and targets before submitting/)).toHaveTextContent("stop dispatching after a failure");
    const review = screen.getByRole("button", { name: "Review and launch" });
    fireEvent.click(await screen.findByRole("checkbox", { name: /香港 VPS/ }));
    fireEvent.click(screen.getByRole("button", { name: "Load more deployment templates" }));
    await screen.findByRole("option", { name: chosen.name });
    fireEvent.change(picker, { target: { value: chosen.id } });
    const title = `Confirm deployment: ${chosen.name}`;
    if (reviewing) {
      fireEvent.click(review);
      await screen.findByRole("dialog", { name: title });
    }
    rerender(form([...first]));
    expect(picker).toHaveValue("");
    expect(review).toBeDisabled();
    if (reviewing) expect(within(screen.getByRole("dialog", { name: title })).getByRole("button", { name: "Deploy now" })).toBeDisabled();
    await act(async () => { resolveLookup({ template: present ? fresh : null }); });
    if (!present) {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(picker).toHaveValue("");
      expect(within(picker).getByRole("option", { name: "Please select a deployment template" })).toBeDisabled();
      expect(review).toBeDisabled();
      fireEvent.submit(review.closest("form")!);
      expect(previews).toEqual(reviewing ? [chosen.id] : []);
      expect(launches).toEqual([]);
      fireEvent.change(picker, { target: { value: "t1" } });
      expect(review).toBeEnabled();
      return;
    }
    expect(picker).toHaveValue(chosen.id);
    if (!reviewing) fireEvent.click(review);
    const dialog = await screen.findByRole("dialog", { name: reviewing ? title : `Confirm deployment: ${fresh.name}` });
    fireEvent.click(within(dialog).getByRole("button", { name: "Deploy now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(previews).toEqual([chosen.id]);
    expect(launches).toEqual([chosen.id]);
  });

  it("withdraws an open preview when the refreshed template no longer exposes its command", async () => {
    loadTargets.mockResolvedValue({ rows: servers.map(row => ({ ...row, available: true })), total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    const chosen = templates[0]!;
    vi.mocked(api.post).mockResolvedValueOnce({ preview: { previewVersion: "checked", renderedCommand: "previously readable command", riskLevel: "low", riskReasons: [], reason: "policy_never", targets: [], targetCount: 1 } });
    const { rerender } = render(<DeploymentLaunchForm templates={[chosen]} />, { locale: "en" });
    fireEvent.click(await screen.findByRole("checkbox", { name: /香港 VPS/ }));
    fireEvent.click(screen.getByRole("button", { name: "Review and launch" }));
    expect(await screen.findByText("previously readable command")).toBeInTheDocument();
    rerender(<DeploymentLaunchForm templates={[{ ...chosen, command: "" }]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("previously readable command")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Deployment template" })).toHaveValue(chosen.id);
  });

  it("identifies the chosen canary and every reviewed address before self-approval", async () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({ id: String(i), name: `Node ${i}`, host: `host-${i}.test`, port: 2222, available: true }));
    loadTargets.mockResolvedValue({ rows, total: 4, enabledCount: 4, page: 1, pageSize: 24 });
    vi.mocked(api.post).mockResolvedValueOnce({ preview: {
      previewVersion: "checked", riskLevel: "high", riskReasons: [], requiresApproval: true, canSelfApprove: true,
      targetCount: 4, targets: [rows[3], ...rows.slice(0, 3)], hasRollbackCommand: true,
    } });
    render(<DeploymentLaunchForm templates={templates} />);
    for (const row of rows) fireEvent.click(await screen.findByRole("checkbox", { name: new RegExp(row.name) }));
    const rollout = within(document.querySelector("[data-deployment-rollout]") as HTMLElement);
    fireEvent.click(rollout.getAllByRole("checkbox")[0]!);
    fireEvent.change(rollout.getAllByRole("combobox")[0]!, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "预览并确认" }));
    const review = within(await screen.findByRole("dialog"));
    expect(review.getByText("首批").closest("li")).toHaveTextContent("Node 3host-3.test:2222");
    expect(review.getByRole("checkbox", { name: /由我批准/ })).toBeInTheDocument();
    fireEvent.click(review.getByText("查看其余 1 台服务器"));
    expect(review.getByText("Node 2").closest("li")).toHaveTextContent("host-2.test:2222");
    expect(api.post).toHaveBeenCalledWith("/api/deployments/preview", expect.objectContaining({ serverIds: ["3", "0", "1", "2"] }));
  });

  it("approves a severe command oneself with one confirmation, which says what it means", async () => {
    loadTargets.mockResolvedValue({ rows: servers.map(row => ({ ...row, available: true })), total: 1, enabledCount: 1, page: 1, pageSize: 24 });
    vi.mocked(api.post).mockReset().mockResolvedValueOnce({ preview: {
      previewVersion: "reviewed", riskLevel: "critical", riskReasons: [], requiresApproval: true, canSelfApprove: true, requiresRiskAck: true,
      targetCount: 1, targets: servers, hasRollbackCommand: true,
    } }).mockResolvedValueOnce({ deployment: { id: "run-1", status: "RUNNING" } });
    render(<DeploymentLaunchForm templates={templates} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /香港 VPS/ }));
    fireEvent.click(screen.getByRole("button", { name: "预览并确认" }));
    const review = within(await screen.findByRole("dialog"));
    expect(review.queryByText(/做了可能无法撤销/)).toBeNull();
    fireEvent.click(review.getByRole("checkbox", { name: /由我批准/ }));
    expect(review.getByText(/做了可能无法撤销/)).toBeInTheDocument();
    expect(review.getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.click(review.getByRole("button", { name: "立即部署" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(JSON.parse(vi.mocked(api.post).mock.calls[1]![1] as string)).toMatchObject({ previewVersion: "reviewed", autoApprove: true, acknowledgeRisk: true });
  });
});
