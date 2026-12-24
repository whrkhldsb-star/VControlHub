import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/toast-provider";
import { I18nProvider } from "@/lib/i18n/provider";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { RollbackDeployButton } from "../rollback-deploy-button";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

const postMock = vi.mocked(api.post);

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <I18nProvider initialLocale="zh">
      <ToastProvider>{children}</ToastProvider>
    </I18nProvider>
  );
}

describe("RollbackDeployButton", () => {
  beforeEach(() => {
    postMock.mockReset();
    refresh.mockReset();
  });

  it("requires an inline confirmation before submitting rollback", async () => {
    const user = userEvent.setup();
    postMock.mockResolvedValueOnce({ rollback: { status: "RUNNING" } }).mockResolvedValueOnce({ rollback: { status: "PENDING" } });

    render(<RollbackDeployButton runId="run_1" templateName="Nginx" />, { wrapper });

    // First click enters confirmation mode
    await user.click(screen.getByRole("button", { name: /回滚到上一版本/ }));

    // It names the deployment, and does not promise a review that the risk rules may not ask for.
    expect(screen.getByText(/^确认回滚部署“Nginx”？.*风险较高时会先等待审批/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /确认回滚/ })).toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();

    // Second click (confirm) actually submits
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith("/api/deployments/run_1/rollback", expect.objectContaining({ reason: expect.any(String) })),
    );
    expect(refresh).toHaveBeenCalled();
    // What became of it is what the server answered.
    expect(await screen.findByText("回滚已开始执行")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /回滚到上一版本/ }));
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));
    expect(await screen.findByText("回滚命令已提交审批")).toBeInTheDocument();
  });

  it("names the risk only when that is what the server refused for, and confirming again accepts it", async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValueOnce(new ApiError(503, { message: "目标离线" }))
      .mockRejectedValueOnce(new ApiError(422, { message: "请先确认风险", details: { requiresRiskAck: true } }));
    render(<RollbackDeployButton runId="run_1" templateName="Nginx" canSelfApprove />, { wrapper });
    await user.click(screen.getByRole("button", { name: /回滚到上一版本/ }));
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));
    expect((await screen.findAllByText("目标离线")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/做了可能无法撤销/)).toBeNull();
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));
    expect(await screen.findByText(/做了可能无法撤销/)).toBeInTheDocument();
    expect(postMock.mock.calls.map(([, body]) => (body as { acknowledgeRisk?: boolean }).acknowledgeRisk)).toEqual([undefined, undefined]);
    postMock.mockResolvedValueOnce({ rollback: { status: "RUNNING" } });
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));
    await waitFor(() => expect(postMock).toHaveBeenLastCalledWith("/api/deployments/run_1/rollback", expect.objectContaining({ autoApprove: true, acknowledgeRisk: true })));
  });

  it("cancels the inline confirmation without submitting rollback", async () => {
    const user = userEvent.setup();

    render(<RollbackDeployButton runId="run_1" templateName="Nginx" />, { wrapper });

    await user.click(screen.getByRole("button", { name: /回滚到上一版本/ }));
    // Cancel button appears in confirmation mode
    await user.click(screen.getByRole("button", { name: /取消/ }));

    expect(screen.queryByRole("button", { name: /确认回滚/ })).not.toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("announces a failed rollback to screen readers", async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValueOnce(new Error("回滚命令缺失"));

    render(<RollbackDeployButton runId="run_1" templateName="Nginx" />, { wrapper });

    await user.click(screen.getByRole("button", { name: /回滚到上一版本/ }));
    await user.click(screen.getByRole("button", { name: /确认回滚/ }));

    // A bare <span> left the failure invisible to assistive tech; Notice(danger)
    // carries role="alert" like every other failure surface in the app.
    // The toast is an alert too, so assert the inline notice specifically.
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.filter((el) => el.hasAttribute("data-notice-tone"))).toEqual([
      expect.objectContaining({ textContent: "回滚命令缺失" }),
    ]);
  });
});
