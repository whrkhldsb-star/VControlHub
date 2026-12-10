import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: fetchMock }));

import { ApiError } from "@/lib/http/api-client-error";
import { ApprovalOverridesSection, draftRelaxes, type ApprovalOverridesList } from "../approval-overrides-section";

const render = (ui: React.ReactElement) => renderWithI18n(ui, { locale: "en" });

const platform = {
  commandApprovalPolicy: "high_risk" as const,
  aiCommandApprovalPolicy: "inherit" as const,
  deployApprovalPolicy: "always" as const,
  commandSelfReview: "platform_admins" as const,
  aiMaxAutomationMode: "auto" as const,
  aiFullAutoAllowCritical: false,
};

function list(overrides: Partial<ApprovalOverridesList> = {}): ApprovalOverridesList {
  return {
    overrides: [{
      id: "rule_1", version: 3, scopeKey: "team:team_a", teamId: "team_a", teamName: "Acme", teamDeleted: false, serverTag: null,
      commandApprovalPolicy: "never", aiCommandApprovalPolicy: null, deployApprovalPolicy: null, aiMaxAutomationMode: "confirm",
      aiFullAutoAllowCritical: null, description: "Acme is trusted", enabled: true, relaxes: ["commandApprovalPolicy"],
    }],
    platform,
    customers: [{ id: "team_a", name: "Acme", deleted: false }, { id: "team_b", name: "Beta", deleted: false }],
    knownPolicyTags: ["prod"],
    canManageAiCeilings: true,
    ...overrides,
  };
}

function respond(map: Record<string, unknown | ((init: RequestInit | undefined) => unknown)>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (typeof url !== "string") return {};
    const key = `${init?.method ?? "GET"} ${url}`;
    const handler = map[key];
    if (handler === undefined) throw new Error(`unexpected ${key}`);
    return typeof handler === "function" ? (handler as (init: RequestInit | undefined) => unknown)(init) : handler;
  });
}

describe("ApprovalOverridesSection", () => {
  beforeEach(() => fetchMock.mockReset());

  it("lists rules with inherited fields and a relax warning", async () => {
    respond({ "GET /api/settings/approval-overrides": list() });
    render(<ApprovalOverridesSection />);
    const rule = await screen.findByText("Customer: Acme");
    const row = rule.closest("li")!;
    expect(within(row).getByText("Relaxes 1 field")).toBeInTheDocument();
    expect(row.querySelector("[data-field='aiCommandApprovalPolicy'] dd")).toHaveTextContent("Inherit platform default");
    expect(row.querySelector("[data-field='commandApprovalPolicy'] dd")).toHaveTextContent("No additional policy review");
    // An AI ceiling reads as the assistant's tier (Manual / Auto / Full auto).
    expect(row.querySelector("[data-field='aiMaxAutomationMode'] dd")).toHaveTextContent("Manual");
    expect(screen.getByText(/Platform defaults — direct commands: Require review for high or critical risk/)).toBeInTheDocument();
  });

  it("creates a tag rule, keeping AI ceilings tighten-only and never relaxing deployment for a tag", async () => {
    const posted: unknown[] = [];
    respond({
      "GET /api/settings/approval-overrides": list({ overrides: [] }),
      "POST /api/settings/approval-overrides": (init: RequestInit | undefined) => { posted.push(JSON.parse(String(init?.body))); return { override: {} }; },
    });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Add rule" }));
    const form = screen.getByRole("form", { name: "New approval policy rule" });
    fireEvent.change(within(form).getByLabelText("Applies to"), { target: { value: "tag" } });
    fireEvent.change(within(form).getByLabelText("Server policy tag"), { target: { value: "PROD" } });
    const deploy = within(form).getByLabelText(/Deployment approval/) as HTMLSelectElement;
    expect([...deploy.options].find((option) => option.value === "never")!.disabled).toBe(true);
    const ceiling = within(form).getByLabelText(/^Maximum AI automation mode/) as HTMLSelectElement;
    expect([...ceiling.options].find((option) => option.value === "full_auto")!.disabled).toBe(true);
    // Three tiers for a new rule; the legacy plan ceiling is not offered.
    expect([...ceiling.options].map((option) => option.value)).toEqual(["", "confirm", "auto", "full_auto"]);
    expect([...ceiling.options].map((option) => option.textContent)).toEqual([expect.stringContaining("Inherit"), "Manual", "Auto", "Full auto"]);
    expect([...(within(form).getByLabelText(/^Allow critical actions in full auto/) as HTMLSelectElement).options].map((option) => option.value)).toEqual(["", "false"]);
    fireEvent.change(ceiling, { target: { value: "confirm" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create rule" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      teamId: null, serverTag: "prod", commandApprovalPolicy: null, aiCommandApprovalPolicy: null, deployApprovalPolicy: null,
      aiMaxAutomationMode: "confirm", aiFullAutoAllowCritical: null, description: null, enabled: true,
    });
  });

  it("refuses an empty rule before sending it", async () => {
    respond({ "GET /api/settings/approval-overrides": list({ overrides: [] }) });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Add rule" }));
    const form = screen.getByRole("form", { name: "New approval policy rule" });
    fireEvent.change(within(form).getByLabelText("Customer"), { target: { value: "team_b" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create rule" }));
    expect(await within(form).findByText(/Set at least one field/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("warns before saving a relaxing edit, sends the version it started from, and keeps the draft beside the latest values on a 409", async () => {
    const patches: unknown[] = [];
    let reads = 0;
    respond({
      "GET /api/settings/approval-overrides": () => {
        reads += 1;
        // Someone else saved version 4 meanwhile.
        return reads === 1 ? list() : list({ overrides: [{ ...list().overrides[0]!, version: 4, aiMaxAutomationMode: "plan", description: "Changed elsewhere" }] });
      },
      "PATCH /api/settings/approval-overrides/rule_1": (init: RequestInit | undefined) => {
        patches.push(JSON.parse(String(init?.body)));
        if (patches.length === 1) throw new ApiError(409, { message: "version_conflict" });
        return { override: {} };
      },
    });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    let form = screen.getByRole("form", { name: "Edit approval policy rule" });
    expect(within(form).getByText("This rule relaxes the platform defaults")).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText("Note (optional)"), { target: { value: "Mine" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save rule" }));
    // The list was read again, and the draft is still there with the latest values beside it.
    const conflict = await screen.findByTestId("approval-override-conflict");
    expect(within(conflict).getByText("Someone else changed this rule")).toBeInTheDocument();
    // A legacy plan ceiling still reads clearly: Manual, read-only.
    expect(conflict.querySelector("[data-field='aiMaxAutomationMode'] dd")).toHaveTextContent("Manual (read-only)");
    form = screen.getByRole("form", { name: "Edit approval policy rule" });
    expect(within(form).getByLabelText("Note (optional)")).toHaveValue("Mine");
    expect(patches[0]).toMatchObject({ expectedVersion: 3, teamId: "team_a", commandApprovalPolicy: "never" });
    // Saving is held until the administrator decides; keeping the draft takes the new version.
    expect(within(form).getByRole("button", { name: "Save rule" })).toBeDisabled();
    fireEvent.click(within(conflict).getByRole("button", { name: "Keep my changes" }));
    fireEvent.click(within(form).getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toMatchObject({ expectedVersion: 4, description: "Mine" });
  });

  it("says the scope is taken when an edit moves a rule onto another rule's scope, without a version conflict", async () => {
    const patches: unknown[] = [];
    respond({
      "GET /api/settings/approval-overrides": list(),
      "PATCH /api/settings/approval-overrides/rule_1": (init: RequestInit | undefined) => {
        patches.push(JSON.parse(String(init?.body)));
        throw new ApiError(409, { message: "scope_exists" });
      },
    });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit approval policy rule" });
    fireEvent.change(within(form).getByLabelText("Customer"), { target: { value: "team_b" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(await within(form).findByText(/A rule for this customer \/ tag already exists/)).toBeInTheDocument();
    expect(screen.queryByTestId("approval-override-conflict")).not.toBeInTheDocument();
    // Nothing to decide about: the draft can be changed and saved again at once.
    expect(within(form).getByRole("button", { name: "Save rule" })).not.toBeDisabled();
  });

  it("asks before a Cancel throws an edited draft away", async () => {
    respond({ "GET /api/settings/approval-overrides": list() });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit approval policy rule" });
    fireEvent.change(within(form).getByLabelText("Note (optional)"), { target: { value: "Half typed" } });
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Discard unsaved changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(within(screen.getByRole("form", { name: "Edit approval policy rule" })).getByLabelText("Note (optional)")).toHaveValue("Half typed");
    fireEvent.click(within(screen.getByRole("form", { name: "Edit approval policy rule" })).getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "Edit approval policy rule" })).not.toBeInTheDocument());
  });

  it("deletes with the expected version after an explicit confirmation", async () => {
    const deletes: unknown[] = [];
    respond({
      "GET /api/settings/approval-overrides": list(),
      "DELETE /api/settings/approval-overrides/rule_1": (init: RequestInit | undefined) => { deletes.push(JSON.parse(String(init?.body))); return { deleted: true }; },
    });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(deletes).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(deletes).toEqual([{ expectedVersion: 3 }]));
  });

  it("previews the effective policy for servers picked by name, customer or tag", async () => {
    const servers = [
      { id: "srv_1", name: "web-1", host: "10.0.0.1", teamName: "Acme", policyTags: ["prod"] },
      { id: "srv_2", name: "db-1", host: "10.0.0.2", teamName: "Beta", policyTags: ["prod", "pci"] },
      { id: "srv_3", name: "lab", host: "10.0.0.3", teamName: "Acme", policyTags: [] },
    ];
    respond({
      "GET /api/settings/approval-overrides": list(),
      "POST /api/settings/approval-overrides/resolve": (init: RequestInit | undefined) => {
        expect(JSON.parse(String(init?.body))).toEqual({ serverIds: ["srv_1", "srv_2"] });
        return {
          policies: { ...platform, commandApprovalPolicy: "always", aiCommandApprovalPolicy: "always", aiMaxAutomationMode: "confirm" },
          platform, overridden: true, degraded: false,
          matchedRules: [{ id: "rule_1", scope: "customer", scopeKey: "team:team_a", fields: ["commandApprovalPolicy"], serverIds: ["srv_1"] }],
          perTarget: [{ serverId: "srv_1", command: "always", ai: "always", deploy: "always", aiMaxAutomationMode: "confirm", aiFullAutoAllowCritical: false, ruleIds: ["rule_1"] }],
          servers: [{ id: "srv_1", name: "web-1", host: "10.0.0.1", teamName: "Acme", policyTags: ["prod"] }],
        };
      },
    });
    const { container } = render(<ApprovalOverridesSection serverOptions={servers} />);
    await screen.findByText("Customer: Acme");
    const search = screen.getByLabelText("Search servers to preview");
    // By customer: both of Acme's servers are offered.
    fireEvent.change(search, { target: { value: "acme" } });
    expect(container.querySelectorAll("[data-preview-option]")).toHaveLength(2);
    fireEvent.click(container.querySelector("[data-preview-option='srv_1']")!);
    // By tag: the one chosen already is not offered again.
    fireEvent.change(search, { target: { value: "prod" } });
    expect([...container.querySelectorAll("[data-preview-option]")].map((option) => option.getAttribute("data-preview-option"))).toEqual(["srv_2"]);
    fireEvent.click(container.querySelector("[data-preview-option='srv_2']")!);
    expect(screen.getByTestId("policy-preview-selection")).toHaveTextContent("2 servers chosen");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Overrides apply")).toBeInTheDocument();
    expect(container.querySelector("[data-effective='commandApprovalPolicy']")).toHaveTextContent("Always require review");
    expect(container.querySelector("[data-effective='aiMaxAutomationMode']")).toHaveTextContent("Manual");
    expect(container.querySelector("[data-preview-server='srv_1']")).toHaveTextContent("team:team_a");
  });

  it("locks the AI ceiling fields without AI operations management access", async () => {
    respond({ "GET /api/settings/approval-overrides": list({ canManageAiCeilings: false, overrides: [] }) });
    render(<ApprovalOverridesSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Add rule" }));
    expect(screen.getByLabelText(/^Maximum AI automation mode/)).toBeDisabled();
    expect(screen.getByLabelText(/^Allow critical actions in full auto/)).toBeDisabled();
  });

  it("computes relaxed fields against the concrete platform defaults", () => {
    const draft = {
      id: null, version: null, scope: "customer" as const, teamId: "t", serverTag: "",
      commandApprovalPolicy: "never" as const, aiCommandApprovalPolicy: "always" as const, deployApprovalPolicy: "high_risk" as const,
      aiMaxAutomationMode: "" as const, aiFullAutoAllowCritical: "" as const, description: "", enabled: true,
    };
    expect(draftRelaxes(draft, platform)).toEqual(["commandApprovalPolicy", "deployApprovalPolicy"]);
  });
});
