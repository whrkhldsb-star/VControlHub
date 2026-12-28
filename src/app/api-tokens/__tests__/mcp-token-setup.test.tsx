import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiTokenManagerClient, type SafeApiToken } from "../api-token-manager-client";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/api-tokens",
  useSearchParams: () => new URLSearchParams(""),
}));

const MCP_SCOPES = ["server:read", "command:read", "command:create", "task:read"];
const existing: SafeApiToken = {
  approvalMode: "high_risk",
  id: "tok_1", name: "CLI", tokenPrefix: "whr_1234", tokenSuffix: "abcdef", scopes: ["read"], expiresAt: null, lastUsedAt: null,
  revokedAt: null, createdAt: new Date("2026-01-01T00:00:00Z"), teamId: "team_1", team: { name: "Ops", slug: "ops" },
};
const page = (tokens: SafeApiToken[]) => ({ tokens, total: tokens.length, totalTokens: tokens.length, activeTokens: tokens.length, nextCursor: null });
const json = (data: unknown, status = 200) => ({ ok: true, status, json: async () => data });

function renderPage(allowedScopes: string[], publicOrigin = { origin: "https://hub.example", source: "configured" as const }, canSkipApproval = false) {
  render(<ApiTokenManagerClient header={{ title: "Personal API token" }} initialPage={page([existing])} pageSize={25} allowedScopes={allowedScopes} canSkipApproval={canSkipApproval} currentCustomerName="Ops" publicOrigin={publicOrigin} />, { locale: "en" });
  fireEvent.click(screen.getByRole("button", { name: "Create API token" }));
  fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "agent" } });
}

const effective = () => screen.getByText(/^This token grants/).textContent ?? "";

describe("the AI operations (MCP) choice on the API token page", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("selects the agent's scopes as one choice in place of the broad read scope, and offers execution as a separate opt-in", () => {
    renderPage(["read", ...MCP_SCOPES, "command:execute", "health:read"]);
    const choice = screen.getByRole("checkbox", { name: "AI operations (MCP)" });
    expect(screen.queryByRole("checkbox", { name: /without approval/ })).not.toBeInTheDocument();
    fireEvent.click(choice);
    expect(choice).toBeChecked();
    for (const scope of MCP_SCOPES) expect(screen.getByLabelText(scope)).toBeChecked();
    expect(screen.getByLabelText("read")).not.toBeChecked();
    expect(screen.getByLabelText("command:execute")).not.toBeChecked();

    const execute = screen.getByRole("checkbox", { name: "Allow direct command execution (command:execute)" });
    const approval = screen.getByRole("combobox", { name: "Command approval" });
    expect(approval).toBeDisabled();
    expect(approval).toHaveValue("always");
    expect(screen.getByText(/This token can only submit commands for approval/)).toBeVisible();
    fireEvent.click(execute);
    expect(screen.getByLabelText("command:execute")).toBeChecked();
    expect(approval).toBeEnabled();
    expect(approval).toHaveValue("high_risk");
    expect(within(approval).queryByRole("option", { name: "No approval" })).toBeNull();
    expect(effective()).toContain("Run commands directly where the approval policy allows");

    // Taking the choice back takes the opt-in with it.
    fireEvent.click(choice);
    for (const scope of [...MCP_SCOPES, "command:execute"]) expect(screen.getByLabelText(scope)).not.toBeChecked();
  });

  it("groups named permissions and selects concrete grants without combining read with narrower reads", () => {
    const scopes = [...MCP_SCOPES, "command:execute", "ticket:read", "ticket:create", "docker:manage"];
    renderPage(["read", ...scopes], undefined, true);
    expect(within(screen.getByRole("group", { name: "Tickets" })).getByText("Submit tickets")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    for (const scope of scopes) expect(screen.getByLabelText(scope)).toBeChecked();
    expect(screen.getByText(/Direct changes to Docker and quick services/)).toBeVisible();
    expect(screen.getByLabelText("read")).not.toBeChecked();
    const approval = screen.getByRole("combobox", { name: "Command approval" });
    fireEvent.change(approval, { target: { value: "never" } });
    expect(approval).toHaveValue("never");
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.getByRole("button", { name: "Create token" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByRole("combobox", { name: "Command approval" })).toHaveValue("high_risk");
  });

  it("submits the chosen mode and preserves a newer mode edited during issuance", async () => {
    const scopes = [...MCP_SCOPES, "command:execute"];
    const created = { ...existing, id: "tok_2", name: "agent", scopes, approvalMode: "never" as const };
    const pending = Promise.withResolvers<ReturnType<typeof json>>();
    const fetchMock = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(json(page([created])));
    vi.stubGlobal("fetch", fetchMock);
    renderPage(["read", ...scopes], undefined, true);
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    const approval = screen.getByRole("combobox", { name: "Command approval" });
    fireEvent.change(approval, { target: { value: "never" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ scopes, approvalMode: "never" });
    fireEvent.change(approval, { target: { value: "always" } });
    await act(async () => pending.resolve(json({ token: "whr_agent_secret", apiToken: created }, 201)));
    expect(await screen.findByText("Command approval: No approval")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Command approval" })).toHaveValue("always");
  });

  it("shows the effective command policy after the owner loses full automation or the execution grant", () => {
    const token = { ...existing, scopes: ["command:create", "command:execute"], approvalMode: "never" as const };
    const inventory = (allowedScopes: string[]) => (
      <ApiTokenManagerClient initialPage={page([token])} pageSize={25} currentCustomerName="Ops" allowedScopes={allowedScopes} />
    );
    const { rerender } = render(inventory(token.scopes), { locale: "en" });
    expect(screen.getByText("Command approval: High risk only")).toBeVisible();
    rerender(inventory(["command:create"]));
    expect(screen.getByText("Command approval: Every command")).toBeVisible();
  });

  it("is not offered to an account that may not grant every scope an agent needs", () => {
    renderPage(["read", "server:read", "command:read", "task:read"]);
    expect(screen.queryByRole("checkbox", { name: "AI operations (MCP)" })).not.toBeInTheDocument();
  });

  it("shows how to connect an agent after the token is made: endpoint, Claude Code and JSON, with a placeholder for the token", async () => {
    const created = { ...existing, id: "tok_2", name: "agent", scopes: MCP_SCOPES };
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ token: "whr_agent_secret", apiToken: created }, 201)).mockResolvedValueOnce(json(page([created, existing])));
    vi.stubGlobal("fetch", fetchMock);
    renderPage(["read", ...MCP_SCOPES, "command:execute"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "AI operations (MCP)" }));
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));

    const setup = within(await screen.findByRole("region", { name: "Connect an AI agent (MCP)" }));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).scopes).toEqual(MCP_SCOPES);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).approvalMode).toBe("always");
    expect(setup.getByText("https://hub.example/api/mcp")).toBeInTheDocument();
    expect(setup.getByText('claude mcp add --transport http vcontrolhub https://hub.example/api/mcp --header "Authorization: Bearer <TOKEN>"')).toBeInTheDocument();
    const config = JSON.parse(setup.getByText(/"mcpServers"/).textContent!);
    expect(config).toEqual({ mcpServers: { vcontrolhub: { type: "http", url: "https://hub.example/api/mcp", headers: { Authorization: "Bearer <TOKEN>" } } } });
    expect(setup.queryByText(/whr_agent_secret/)).toBeNull();
    expect(JSON.parse(setup.getByText(/"action": "list"/).textContent!)).toEqual({ action: "list", input: { search: "servers" } });
    for (const name of ["Copy address", "Copy command", "Copy configuration"]) expect(setup.getByRole("button", { name })).toBeInTheDocument();
    expect(setup.getByText("To cut the agent off at once, revoke this token in the list below.")).toBeInTheDocument();
    expect(setup.queryByText(/clear text/)).toBeNull();
  });

  it("warns before an agent is connected over plain HTTP", async () => {
    const agent = { ...existing, id: "tok_3", name: "agent", scopes: ["command:create"] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ token: "whr_one", apiToken: agent }, 201)).mockResolvedValueOnce(json(page([agent]))));
    renderPage(["read", "command:create"], { origin: "http://203.0.113.5:3000", source: "configured" });
    fireEvent.click(screen.getByLabelText("read"));
    fireEvent.click(screen.getByLabelText("command:create"));
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    const setup = within(await screen.findByRole("region", { name: "Connect an AI agent (MCP)" }));
    expect(setup.getByText(/This address uses HTTP, so the token would travel in clear text/)).toBeInTheDocument();
  });

  it("lets a read-only script token open the agent setup on demand", async () => {
    const script = { ...existing, id: "tok_4", name: "agent", scopes: ["read"] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ token: "whr_two", apiToken: script }, 201)).mockResolvedValueOnce(json(page([script]))));
    renderPage(["read", ...MCP_SCOPES]);
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await screen.findByText("whr_two");
    expect(screen.queryByRole("region", { name: "Connect an AI agent (MCP)" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect an AI agent (MCP)" }));
    expect(screen.getByRole("region", { name: "Connect an AI agent (MCP)" })).toBeVisible();
  });
});
