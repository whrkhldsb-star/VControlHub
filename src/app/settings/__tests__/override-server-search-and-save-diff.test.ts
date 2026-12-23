import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { fireEvent, screen } from "@testing-library/react";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { browserT } from "@/lib/i18n/browser-translations";

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("S2-P2-13 · servers are found by name, customer or tag, and an edited draft survives", () => {
  it("matches every word against name, address, customer and tags", async () => {
    const { matchPreviewServers, draftChanged } = await import("@/app/settings/approval-overrides-section");
    const servers = [
      { id: "a", name: "web-1", host: "10.0.0.1", teamName: "Acme", policyTags: ["prod"] },
      { id: "b", name: "db-1", host: "10.0.0.2", teamName: "Beta", policyTags: ["prod", "pci"] },
    ];
    expect(matchPreviewServers(servers, "prod").map((server) => server.id)).toEqual(["a", "b"]);
    expect(matchPreviewServers(servers, "prod beta").map((server) => server.id)).toEqual(["b"]);
    expect(matchPreviewServers(servers, "prod", new Set(["a"])).map((server) => server.id)).toEqual(["b"]);
    expect(matchPreviewServers(servers, "  ")).toEqual([]);
    const draft = { id: "r", version: 1, scope: "customer" as const, teamId: "t", serverTag: "", commandApprovalPolicy: "" as const, aiCommandApprovalPolicy: "" as const, deployApprovalPolicy: "" as const, aiMaxAutomationMode: "" as const, aiFullAutoAllowCritical: "" as const, description: "", enabled: true };
    expect(draftChanged(draft, { ...draft })).toBe(false);
    expect(draftChanged({ ...draft, description: "typed" }, draft)).toBe(true);
  });
});

/* ── UX polish ──────────────────────────────────────────────────── */

describe("Shard 2 polish", () => {
  it("disables Save with nothing to save and names select and switch values in the diff", async () => {
    const { SaveButtonWithDiff, renderDiffValue } = await import("@/app/settings/settings-save-confirm");
    const t = (key: string) => browserT(key, "en");
    const options = [{ value: "high_risk", labelKey: "settingsClient.option.approval.high_risk" }];
    expect(renderDiffValue("high_risk", t, 60, "select", options)).toBe(browserT("settingsClient.option.approval.high_risk", "en"));
    expect(renderDiffValue("true", t, 60, "switch")).toBe("On");
    expect(renderDiffValue("false", t, 60, "switch")).toBe("Off");
    expect(renderDiffValue("secret", t, 60, "password")).toBe(browserT("settingsClient.maskedSecret", "en"));
    const props = { expanded: false, onToggleExpand: vi.fn(), saving: false, onClick: vi.fn() };
    const { rerender } = renderWithI18n(createElement(SaveButtonWithDiff, { ...props, pendingChanges: [] }), { locale: "en" });
    // It says why when it is pressed, so it stays reachable.
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(save);
    expect(props.onClick).not.toHaveBeenCalled();
    rerender(createElement(SaveButtonWithDiff, { ...props, pendingChanges: [{ key: "k", labelKey: "l", oldValue: "a", newValue: "b", riskLevel: "low", sectionId: "s", fieldType: "text" }] }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});
