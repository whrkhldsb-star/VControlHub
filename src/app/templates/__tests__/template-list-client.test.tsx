import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { TemplateListClient } from "../template-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";
import { isTouchTarget } from "@/test/ui-assertions";

const loadTargets = vi.hoisted(() => vi.fn());
vi.mock("@/components/command/inventory-actions", () => ({ loadServerOperationTargets: loadTargets }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
// The form's unsaved-changes guard intercepts navigation through the router (the page's filters keep the rest).
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const baseTemplate = {
  id: "tmpl_1",
  name: "Docker Compose 更新",
  description: "部署服务",
  command: "cd {{project_dir}} && docker compose up -d",
  variables: ["project_dir"],
  tags: ["deploy"],
  isBuiltin: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  creator: { username: "admin", displayName: null },
};

function renderClient() {
  return render(
    <ToastProvider>
      <TemplateListClient
        header={{ title: "命令模板" }}
        templates={[baseTemplate]}
        canCreate={true}
        canDeploy={true}
        canReadDeployments={true}
      />
    </ToastProvider>,
  );
}

/** What the server says a launch will do; `launch` answers the launch itself. */
const ORDINARY = { previewVersion: "reviewed", renderedCommand: "server rendering", renderedRollbackCommand: null, riskLevel: "medium", riskReasons: ["medium.default"], denylisted: false, requiresApproval: false, reason: "policy_low_risk", canSelfApprove: false, requiresRiskAck: false, targetCount: 1 };
function answerLaunch(preview: object, ...launches: Array<() => Promise<unknown>>) {
  vi.mocked(api.post).mockImplementation(async (url) => (url === "/api/deployments/preview" ? { preview } : launches.shift()?.()));
}
const launches = () => vi.mocked(api.post).mock.calls.filter(([url]) => url === "/api/deployments");
async function fillLaunch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "一键下发" }));
  await user.type(screen.getByLabelText("变量 project_dir"), "/srv/app");
  await user.click(await screen.findByRole("checkbox", { name: /生产 VPS/ }));
}

describe("TemplateListClient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/templates");
    vi.restoreAllMocks();
    loadTargets.mockResolvedValue({
      enabledCount: 1, total: 1, page: 1, pageSize: 20,
      rows: [{ id: "srv_1", name: "生产 VPS", host: "example.test", available: true, reason: null }],
    });
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.delete).mockReset();
  });

  it("uses an in-app confirmation before deleting a template", async () => {
    const user = userEvent.setup();
    const nativeConfirm = vi.spyOn(window, "confirm");
    vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

    renderClient();

    await user.click(await openRowMenuItem(user, "删除"));

    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "删除命令模板" })).toHaveTextContent("Docker Compose 更新");
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "删除命令模板" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(await openRowMenuItem(user, "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/command-templates?id=tmpl_1"));
  });

  it("shows an API error toast and keeps the template visible when deletion fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("无权删除模板"));

    renderClient();

    await user.click(await openRowMenuItem(user, "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/command-templates?id=tmpl_1"));
    // In the dialog that asked, which stays open.
    const dialog = screen.getByRole("dialog", { name: "删除命令模板" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("无权删除模板");
    expect(screen.getAllByText("无权删除模板")).toHaveLength(1);
    expect(screen.getAllByText("Docker Compose 更新").length).toBeGreaterThan(0);
  });

  it("does not call a deletion failed because the list could not be read again afterwards", async () => {
    // The list was read again inside the same try: with the template gone and that request unanswered, the
    // toast said "删除失败" and the card stayed.
    const user = userEvent.setup();
    vi.mocked(api.delete).mockResolvedValueOnce(undefined);
    vi.mocked(api.get).mockRejectedValueOnce(new Error("连接已断开"));
    renderClient();
    await user.click(await openRowMenuItem(user, "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    expect(await screen.findByText("模板已删除")).toBeInTheDocument();
    expect(screen.queryByText("删除失败")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Docker Compose 更新" })).not.toBeInTheDocument());
    expect(await screen.findByText("连接已断开")).toBeInTheDocument();
  });

  it("says that no template carries the tag, with the way out, instead of that there are none", async () => {
    // A bookmark or a link with a tag that no template has any more: "暂无命令模板" above nothing, with the
    // templates one click away and no chip selected to say why.
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/templates?tag=retired");
    renderClient();
    expect(await screen.findByText("没有带 #retired 标签的模板")).toBeInTheDocument();
    expect(screen.queryByText("暂无命令模板")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(await screen.findByRole("heading", { name: "Docker Compose 更新" })).toBeInTheDocument();
  });

  it("says why a deployment cannot be sent when there is no server to send it to", async () => {
    const user = userEvent.setup();
    loadTargets.mockResolvedValueOnce({ enabledCount: 0, rows: [], page: 1, pageSize: 20, total: 0 });
    render(
      <ToastProvider>
        <TemplateListClient templates={[baseTemplate]} canCreate={false} canDeploy />
      </ToastProvider>,
    );
    await user.click(screen.getByRole("button", { name: "一键下发" }));
    // A disabled button over an empty row of targets said nothing.
    expect(await screen.findByText("没有可下发的已启用服务器")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即执行" })).toBeDisabled();
  });

  it("requires all template variables before submitting a deployment", async () => {
    const user = userEvent.setup();

    renderClient();

    await user.click(screen.getByRole("button", { name: "一键下发" }));
    expect(screen.getByLabelText("变量 project_dir")).toBeInTheDocument();
    await user.click(await screen.findByRole("checkbox", { name: /生产 VPS/ }));
    // The placeholder still stands in the command above: there is nothing to send yet.
    expect(screen.getByTestId("template-deploy-preview")).toHaveTextContent("{{project_dir}}");
    expect(screen.getByRole("button", { name: "立即执行" })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("says under the form which value is refused, before anything is sent", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValue(new Error("变量 project_dir 必须是绝对路径（以 / 开头），不能包含 .. 或换行"));
    renderClient();
    await fillLaunch(user);
    expect(await screen.findByText(/变量 project_dir 必须是绝对路径/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即执行" })).toBeDisabled();
    expect(launches()).toHaveLength(0);
  });

  it("asks once before a launch of high risk, then sends it with the launcher's own approval", async () => {
    const user = userEvent.setup();
    answerLaunch({ ...ORDINARY, riskLevel: "high", riskReasons: ["high.recursive_delete"], requiresApproval: true, reason: "risk_high", canSelfApprove: true, requiresRiskAck: true },
      () => Promise.resolve({ deployment: { id: "dep_1", status: "RUNNING", commandRequestId: "cmd_1" } }));
    renderClient();
    await fillLaunch(user);
    expect(await screen.findByText(/再确认一次/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即执行" }));
    expect(launches()).toHaveLength(0);
    const dialog = screen.getByRole("dialog", { name: "执行“Docker Compose 更新”？" });
    expect(within(dialog).getByText("server rendering")).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "确认并立即执行" }));
    await waitFor(() => expect(launches()).toHaveLength(1));
    expect(launches()[0]![1]).toMatchObject({ autoApprove: true, acknowledgeRisk: true });
    expect(await screen.findByText("已开始执行")).toBeInTheDocument();
  });

  it("refreshes a stale template preview without submitting the replacement until the next click", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({ preview: ORDINARY })
      .mockRejectedValueOnce(new ApiError(409, { error: "Preview changed" }))
      .mockResolvedValueOnce({ preview: { ...ORDINARY, renderedCommand: "new version", previewVersion: "next" } })
      .mockResolvedValueOnce({ deployment: { id: "dep", status: "RUNNING" } });
    renderClient();
    await fillLaunch(user);
    expect(await screen.findByText("server rendering")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "立即执行" }));
    expect(await screen.findByText("new version")).toBeVisible();
    expect(launches()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "立即执行" }));
    expect(launches()[1]?.[1]).toMatchObject({ previewVersion: "next" });
  });

  it("says that it will wait, and leads to the request, where somebody else has to approve", async () => {
    const user = userEvent.setup();
    answerLaunch({ ...ORDINARY, requiresApproval: true, reason: "no_execute_permission" }, () => Promise.resolve({ deployment: { id: "dep_1", status: "PENDING", commandRequestId: "cmd_1" } }));
    renderClient();
    await fillLaunch(user);
    expect(await screen.findByText("提交后要等审批人批准才执行。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "提交审批" }));
    await waitFor(() => expect(launches()).toHaveLength(1));
    expect(launches()[0]![1]).not.toHaveProperty("autoApprove");
    const said = (await screen.findByText("已提交，等待审批后执行")).closest('[role="status"]') as HTMLElement;
    expect(within(said).getByRole("link", { name: "查看申请" })).toHaveAttribute("href", "/requests?requestId=cmd_1");
  });

  it.each(["FAILED", "CANCELLED", "REJECTED"])("keeps the draft and renews the key after a %s receipt", async status => {
    const user = userEvent.setup();
    answerLaunch(ORDINARY, () => Promise.reject(new Error("部署服务不可用")), () => Promise.resolve({ deployment: { status } }), () => Promise.resolve({ deployment: { status: "PENDING" } }));

    renderClient();

    await fillLaunch(user);
    const send = async () => { await waitFor(() => expect(screen.getByRole("button", { name: "立即执行" })).toBeEnabled()); await user.click(screen.getByRole("button", { name: "立即执行" })); };
    await send();

    expect(await screen.findByText("部署服务不可用")).toBeInTheDocument();
    expect(screen.getByLabelText("变量 project_dir")).toHaveValue("/srv/app");
    expect(screen.getByRole("checkbox", { name: /生产 VPS/ })).toBeChecked();
    const key = () => launches().at(-1)?.[2]?.headers;
    const first = key();
    await send();
    await waitFor(() => expect(launches()).toHaveLength(2));
    expect(key()).toEqual(first);
    expect(screen.getByLabelText("变量 project_dir")).toHaveValue("/srv/app");
    await send();
    await waitFor(() => expect(launches()).toHaveLength(3));
    expect(key()).not.toEqual(first);
  });

  it("creates command templates with visible labels instead of placeholder-only fields", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ id: "tmpl_new" });
    vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

    renderClient();

    await user.click(screen.getByRole("button", { name: "创建模板" }));
    await user.type(screen.getByLabelText("模板名称"), "重启 Web 服务");
    await user.type(screen.getByLabelText("描述"), "滚动重启");
    await user.type(screen.getByLabelText("命令内容"), "systemctl restart nginx");
    await user.type(screen.getByLabelText("回滚命令（可选）"), "systemctl restart nginx-old");
    await user.type(screen.getByLabelText("标签（逗号分隔）"), "ops, nginx");
    await user.click(screen.getByRole("button", { name: "创建模板" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/api/command-templates",
        {
          name: "重启 Web 服务",
          description: "滚动重启",
          command: "systemctl restart nginx",
          rollbackCommand: "systemctl restart nginx-old",
          tags: ["ops", "nginx"],
        },
      ),
    );
    // Said, and the form folds away: it used to close without a word.
    expect(await screen.findByText("模板已创建")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("模板名称")).not.toBeInTheDocument());
  });

  // A template could not be changed once created: fixing its command meant deleting it and writing it again.
  it("opens a template in the form with its values and saves the changes to it", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({ template: { id: "tmpl_1" } });
    vi.mocked(api.get).mockResolvedValueOnce({ templates: [] });

    renderClient();

    await user.click(await openRowMenuItem(user, "编辑"));
    expect(screen.getByRole("heading", { name: "编辑命令模板：Docker Compose 更新" })).toBeInTheDocument();
    expect(screen.getByLabelText("模板名称")).toHaveValue("Docker Compose 更新");
    expect(screen.getByLabelText("命令内容")).toHaveValue("cd {{project_dir}} && docker compose up -d");
    expect(screen.getByLabelText("标签（逗号分隔）")).toHaveValue("deploy");
    expect(await openRowMenuItem(user, /^编辑/)).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");

    await user.clear(screen.getByLabelText("描述"));
    await user.type(screen.getByLabelText("标签（逗号分隔）"), ", docker");
    await user.click(screen.getByRole("button", { name: "保存修改" }));

    // What changed: the emptied description (sent as "", which clears it) and the tags.
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/command-templates", {
      id: "tmpl_1",
      description: "",
      tags: ["deploy", "docker"],
    }));
    expect(await screen.findByText("已保存对“Docker Compose 更新”的修改")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("模板名称")).not.toBeInTheDocument());
  });

  it("submits template launches through deployment runs", async () => {
    const user = userEvent.setup();
    answerLaunch(ORDINARY, () => Promise.resolve({ deployment: { id: "deploy_1", status: "RUNNING", commandRequestId: "cmd_1" } }));

    renderClient();

    await fillLaunch(user);
    // Ordinary work: said beforehand, and no question after the button.
    expect(await screen.findByText("点击后立即执行。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "立即执行" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/api/deployments",
        {
          templateId: "tmpl_1",
          serverIds: ["srv_1"],
          variables: { project_dir: "/srv/app" },
          previewVersion: "reviewed",
          reason: "从模板中心下发：Docker Compose 更新",
        },
        { headers: { "Idempotency-Key": expect.any(String) } },
      ),
    );
    const said = (await screen.findByText("已开始执行")).closest('[role="status"]') as HTMLElement;
    expect(within(said).getByRole("link", { name: "查看进度" })).toHaveAttribute("href", "/deployments?deploymentId=deploy_1");
    // Sent: the panel folds away, so that a second press does not send it again.
    await waitFor(() => expect(screen.queryByRole("button", { name: "立即执行" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "一键下发" })).toBeInTheDocument();
  });

  it("shows the six most used tags, and the rest on request", async () => {
    const user = userEvent.setup();
    const templates = ["docker", "docker", "docker", "nginx", "nginx", "logs", "disk", "mail", "cron", "backup", "ssl"].map((tag, index) => ({ ...baseTemplate, id: `t${index}`, name: `T${index}`, tags: [tag] }));
    render(<ToastProvider><TemplateListClient templates={templates} canCreate={false} /></ToastProvider>);
    const tags = () => screen.getAllByRole("button", { name: /^#/ }).map((chip) => chip.textContent);
    expect(tags()).toHaveLength(6);
    expect(tags().slice(0, 2)).toEqual(["#docker", "#nginx"]);
    await user.click(screen.getByRole("button", { name: "还有 2 个" }));
    expect(tags()).toHaveLength(8);
    await user.click(screen.getByRole("button", { name: "#ssl" }));
    await user.click(screen.getByRole("button", { name: "收起" }));
    // The chosen tag stays in sight.
    expect(tags()).toContain("#ssl");
  });

  describe("touch targets (TR-022 R19 mobile)", () => {
    function mockHeightsBySelector(measurements: Record<string, number>) {
      // jsdom reports getBoundingClientRect as 0x0. Control heights come from
      // design tokens (--control-height is 44px on touch screens), so report the
      // requested height for elements that are touch targets by construction.
      const height = Math.max(...Object.values(measurements));
      const original = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (isTouchTarget(this)) {
          return { x: 0, y: 0, top: 0, left: 0, right: height, bottom: height, width: height, height, toJSON: () => ({}) } as DOMRect;
        }
        return original.call(this);
      };
      return () => {
        Element.prototype.getBoundingClientRect = original;
      };
    }

    it("renders the card's menu button with at least 44px height/width", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        renderClient();
        const btn = screen.getByRole("button", { name: MORE_ACTIONS });
        const rect = btn.getBoundingClientRect();
        expect(rect.height).toBeGreaterThanOrEqual(44);
        expect(rect.width).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the + 创建模板 trigger with at least 44px height", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        renderClient();
        const btn = screen.getByRole("button", { name: "创建模板" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the deploy panel primary/cancel buttons with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        renderClient();
        await actor.click(screen.getByRole("button", { name: "一键下发" }));
        expect(screen.getByRole("button", { name: "立即执行" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(screen.getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the create-template form primary/cancel buttons with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        renderClient();
        await actor.click(screen.getByRole("button", { name: "创建模板" }));
        expect(screen.getByRole("button", { name: "创建模板" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(screen.getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });

    it("renders the delete-confirm dialog buttons with at least 44px height", async () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        const actor = userEvent.setup();
        renderClient();
        await actor.click(await openRowMenuItem(actor, "删除"));
        const dialog = await screen.findByRole("dialog", { name: "删除命令模板" });
        expect(within(dialog).getByRole("button", { name: "确认删除" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(within(dialog).getByRole("button", { name: "取消" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });
  });
});
