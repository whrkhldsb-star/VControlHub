import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CommandDetailDialog } from "@/components/command/command-detail-dialog";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

it.each([
  { locale: "zh", risk: "低风险", origin: "手动", identifiers: "技术详情", copy: "复制详情", skipped: "未执行（金丝雀执行失败）" },
  { locale: "en", risk: "Low risk", origin: "Manual", identifiers: "Technical details", copy: "Copy details", skipped: "Not run (Canary failed)" },
] as const)("localizes command metadata in $locale while preserving host output and copyable codes", async ({ locale, risk, origin, identifiers, copy, skipped }) => {
  const actor = userEvent.setup();
  const stdout = "Background SSH execution completed 1/1 targets.";
  vi.mocked(api.get).mockResolvedValueOnce({ command: {
    id: "internal-request", command: "hostname", title: "Hostnames", status: "FAILED",
    riskLevel: "low", origin: "USER_UI", haltReason: "CANARY_FAILED",
    targets: [
      { id: "first-target", status: "FAILED", server: { id: "first-server", name: "db" }, exitCode: 1, stdout, stderr: "connect ECONNREFUSED" },
      { id: "next-target", status: "CANCELLED", skipReason: "CANARY_FAILED" },
    ],
  } });
  renderWithI18n(<CommandDetailDialog commandRequestId="internal-request" open onClose={vi.fn()} canCreateCommands={false} />, { locale });
  expect(await screen.findByText(stdout)).toBeVisible();
  expect(screen.getByText("connect ECONNREFUSED")).toBeVisible();
  expect(screen.getByText(risk)).toBeVisible();
  expect(screen.getByText(origin)).toBeVisible();
  expect(screen.getByText(skipped)).toBeVisible();
  const details = screen.getByText(identifiers).closest("details")!;
  expect(details.open).toBe(false);
  expect(screen.getByText(/internal-request/)).not.toBeVisible();
  await actor.click(screen.getByText(identifiers));
  await actor.click(screen.getByRole("button", { name: copy }));
  const text = await navigator.clipboard.readText();
  expect(text).toContain("internal-request");
  expect(text).toContain("USER_UI");
  expect(text).toContain("first-server");
  expect(text).toContain("next-target");
  expect(text).not.toContain(stdout);
});

const target = (id: string, status: string, extra = {}) => ({ id, status, exitCode: status === "COMPLETED" ? 0 : null, stdout: null, stderr: null, server: { id: `srv-${id}`, name: id }, ...extra });
const command = (status: string, targets: object[]) => ({ command: { id: "cmd-1", command: "apt upgrade", title: "Upgrade", status, targets } });

it("begins with the servers where it failed, and offers to run it again only there", async () => {
  vi.mocked(api.get).mockResolvedValueOnce(command("FAILED", [
    target("web-1", "COMPLETED", { stdout: "done" }), target("web-2", "COMPLETED", { stdout: "done" }), target("db-1", "FAILED", { exitCode: 255, stderr: "refused" }),
  ]));
  renderWithI18n(<CommandDetailDialog commandRequestId="cmd-1" open onClose={vi.fn()} canCreateCommands />, { locale: "en" });
  expect(await screen.findByText("3 servers: 1 failed, 2 succeeded")).toBeVisible();
  expect(screen.getAllByText(/^(web|db)-\d$/).map((name) => name.textContent)).toEqual(["db-1", "web-1", "web-2"]);
  expect(screen.getByRole("link", { name: "Run again on the 1 server where it failed…" })).toHaveAttribute("href", "/commands?fromRequestId=cmd-1&targets=failed");
});

it("says of a server that is still at it whether output comes while it runs or at the end", async () => {
  vi.mocked(api.get).mockResolvedValueOnce(command("RUNNING", [
    target("linux-1", "RUNNING", { executionChannel: "SSH" }), target("win-1", "RUNNING", { executionChannel: "AGENT" }), target("linux-2", "RUNNING", { stdout: "tick 1" }),
  ]));
  renderWithI18n(<CommandDetailDialog commandRequestId="cmd-1" open onClose={vi.fn()} canCreateCommands canCancel />, { locale: "zh" });
  expect(await screen.findByText("3 台服务器：3 台执行中")).toBeVisible();
  expect(screen.getByText(/还没有输出/)).toBeVisible();
  expect(screen.getByText(/输出在结束后显示/)).toBeVisible();
  expect(screen.getByText("tick 1")).toBeVisible();
  expect(screen.queryByText(/未知/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "中止命令" })).toBeEnabled();
  // Nothing has failed yet, so there is nothing to repeat for a part of the servers.
  expect(screen.queryByRole("link", { name: /失败的/ })).not.toBeInTheDocument();
});
