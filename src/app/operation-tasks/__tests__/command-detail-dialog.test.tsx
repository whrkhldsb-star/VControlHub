import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CommandDetailDialog } from "../command-detail-dialog";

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
