import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/settings",
}));

import { UnifiedSettingsPageClient } from "../unified-settings-page-client";

const render = (ui: React.ReactElement) => renderWithI18n(ui, { locale: "en" });

describe("settings — approval policy overrides mount (R20 Item 1)", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "#");
    api.get.mockReset();
  });

  it("opens the AI tab at the overrides section for a platform administrator", async () => {
    api.get.mockImplementation(async (url: unknown) => (url === "/api/settings/approval-overrides"
      ? { overrides: [], platform: { commandApprovalPolicy: "never", aiCommandApprovalPolicy: "high_risk", deployApprovalPolicy: "always", commandSelfReview: "platform_admins", aiMaxAutomationMode: "full_auto", aiFullAutoAllowCritical: false }, customers: [], knownPolicyTags: [], canManageAiCeilings: true }
      : {}));
    window.history.replaceState(null, "", "#approval-overrides");
    const { container } = render(<UnifiedSettingsPageClient settings={{}} canManage canManagePolicyOverrides />);
    await act(vi.dynamicImportSettled);
    expect(await screen.findByText("No overrides: every server follows the platform defaults.")).toBeInTheDocument();
    expect(container.querySelector("section#approval-overrides")).not.toBeNull();
    expect(screen.getAllByText("Approval policy overrides").length).toBeGreaterThan(0);
  });

  it("never renders the section (or loads rules) without the platform administrator flag", async () => {
    api.get.mockResolvedValue({});
    window.history.replaceState(null, "", "#approval-overrides");
    const { container } = render(<UnifiedSettingsPageClient settings={{}} canManage />);
    await act(vi.dynamicImportSettled);
    expect(container.querySelector("section#approval-overrides")).toBeNull();
    expect(api.get.mock.calls.some(([url]) => url === "/api/settings/approval-overrides")).toBe(false);
  });
});
