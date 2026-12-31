import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ResendDeployButton } from "../resend-deploy-button";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

it("says whether a repeated deployment started or waits for approval, as the server decided", async () => {
  const user = userEvent.setup();
  const review = { preview: { previewVersion: "pinned", renderedCommand: "echo reviewed", targets: [], riskLevel: "medium" } };
  vi.mocked(api.post).mockResolvedValueOnce(review).mockResolvedValueOnce({ deployment: { status: "RUNNING" } })
    .mockResolvedValueOnce(review).mockResolvedValueOnce({ deployment: { status: "PENDING" } });
  renderWithI18n(<ResendDeployButton templateId="t1" variables={{ version: "2" }} serverIds={["s1"]} reason="again" />, { locale: "zh" });
  const repeat = async () => {
    await user.click(screen.getByRole("button", { name: "按此记录重发" }));
    expect(screen.getByText(/风险较高时会先等待审批/)).toBeVisible();
    expect(await screen.findByText("echo reviewed")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "确认重发" }));
  };
  await repeat();
  expect(await screen.findByText("部署已开始执行")).toBeInTheDocument();
  await repeat();
  expect(await screen.findByText("部署已提交，等待审批")).toBeInTheDocument();
  expect(refresh).toHaveBeenCalledTimes(2);
  for (const [url, body] of vi.mocked(api.post).mock.calls) {
    if (url === "/api/deployments") expect(JSON.parse(String(body))).toMatchObject({ previewVersion: "pinned", serverIds: ["s1"] });
  }
});
