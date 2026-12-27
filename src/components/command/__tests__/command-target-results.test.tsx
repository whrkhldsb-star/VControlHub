import { screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CommandTargetResults, type CommandTargetDetail } from "@/components/command/command-target-results";

const target = (name: string, status: string, exitCode: number | null): CommandTargetDetail =>
  ({ id: name, status, exitCode, stdout: status === "COMPLETED" ? " 10:00:01 up 3 days" : null, stderr: null, server: { id: name, name } });

it("links failed or uncertain targets to their visible servers only", () => {
  renderWithI18n(<CommandTargetResults targets={[
    target("healthy", "COMPLETED", 0),
    target("db & primary", "FAILED", 1),
    { ...target("restricted", "FAILED", 1), server: null, serverId: "restricted" },
    { ...target("unknown", "CANCELLED", null), outcomeUnknown: true },
  ]} />);
  expect(screen.getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
    "/servers?serverId=db%20%26%20primary", "/servers?serverId=unknown",
  ]);
});

it("says one state on a server's line: running until it is done, then its exit code beside the outcome", () => {
  // The status and the exit code are read one after the other: the exit code can arrive while the status still says running.
  renderWithI18n(<CommandTargetResults targets={[target("r7-new", "RUNNING", 0), target("r2-web-1", "COMPLETED", 0)]} />);
  const running = screen.getByText("r7-new").closest("[data-inset]") as HTMLElement;
  expect(within(running).getByText("执行中")).toBeVisible();
  expect(within(running).queryByText("退出码 0")).toBeNull();
  const done = screen.getByText("r2-web-1").closest("[data-inset]") as HTMLElement;
  expect(within(done).getByText("退出码 0")).toBeVisible();
  expect(within(done).getByText("已完成")).toBeVisible();
});
