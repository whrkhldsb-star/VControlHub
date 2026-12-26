import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, createRef } from "react";
import type { TransferFormHandle } from "@/app/servers/server-card-transfer-form";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), get: vi.fn(), post: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { browserT } from "@/lib/i18n/browser-translations";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── Server transfer panel ──────────────────────────────────────── */

describe("minor · a failed transfer pre-check is not a dead end", () => {
  const teams = { teams: [{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Beta" }] };
  const openPanel = async () => {
    const { ServerCardTransferForm } = await import("@/app/servers/server-card-transfer-form");
    const form = createRef<TransferFormHandle>();
    const view = renderWithI18n(createElement(ServerCardTransferForm, { ref: form, serverId: "srv_1", serverName: "web", currentTeamId: "team_a" }), { locale: "en" });
    act(() => form.current!.open());
    await screen.findByTestId("server-transfer-panel");
    return view;
  };
  const previewCalls = () => mocks.get.mock.calls.filter(([url]) => String(url).endsWith("/transfer")).length;

  it("offers Retry pre-check, and the pre-check that then succeeds takes over", async () => {
    let previewWorks = false;
    mocks.get.mockImplementation(async (url: string) => {
      if (url === "/api/teams?view=directory") return teams;
      if (!previewWorks) throw new Error("gateway timeout");
      return { serverId: "srv_1", teamId: "team_a", blockers: [], sshKeyBound: false, gatewayActive: false, lostFileReceipts: 0 };
    });
    await openPanel();
    const failed = await screen.findByTestId("server-transfer-preview-failed");
    expect(failed).toHaveTextContent(browserT("serverCardActions.transfer.previewFailed", "en"));
    expect(previewCalls()).toBe(1);
    // The confirmation a lost receipt needs stays reachable while nothing says whether there is one.
    expect(screen.getByLabelText(/old file Agent has stopped/)).toBeInTheDocument();
    expect(screen.getByTestId("server-transfer-agent-fallback-hint")).toHaveTextContent(browserT("serverCardActions.transfer.fileAgentStoppedUnknown", "en"));

    previewWorks = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry pre-check" }));
    expect(await screen.findByTestId("server-transfer-ready")).toBeInTheDocument();
    expect(previewCalls()).toBe(2);
    expect(screen.queryByTestId("server-transfer-preview-failed")).not.toBeInTheDocument();
    // Nothing was found: the destructive confirmation is not offered any more.
    expect(screen.queryByLabelText(/old file Agent has stopped/)).not.toBeInTheDocument();
  });

  it("sends the old file Agent confirmation when the operator ticked it without a pre-check, and only then", async () => {
    mocks.get.mockImplementation(async (url: string) => {
      if (url === "/api/teams?view=directory") return teams;
      throw new Error("gateway timeout");
    });
    const first = await openPanel();
    await screen.findByTestId("server-transfer-preview-failed");
    const confirm = () => screen.getByRole("button", { name: browserT("serverCardActions.transfer.confirm", "en") });
    fireEvent.change(screen.getByLabelText("Target customer"), { target: { value: "team_b" } });
    fireEvent.click(screen.getByLabelText(/credentials have been rotated/));
    // Not required while it is unknown: the transfer can be tried without it.
    expect(confirm()).toBeEnabled();
    fireEvent.click(confirm());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0]![1]).toMatchObject({ teamId: "team_b", previousTeamId: "team_a", credentialsRotated: true, fileAgentStopped: false });
    first.unmount();

    await openPanel();
    await screen.findByTestId("server-transfer-preview-failed");
    fireEvent.change(screen.getByLabelText("Target customer"), { target: { value: "team_b" } });
    fireEvent.click(screen.getByLabelText(/credentials have been rotated/));
    fireEvent.click(screen.getByLabelText(/old file Agent has stopped/));
    fireEvent.click(confirm());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[1]![1]).toMatchObject({ teamId: "team_b", fileAgentStopped: true });
  });

  it("still requires the confirmation where the pre-check found a lost receipt", async () => {
    mocks.get.mockImplementation(async (url: string) => (url === "/api/teams?view=directory" ? teams
      : { serverId: "srv_1", teamId: "team_a", blockers: [], sshKeyBound: false, gatewayActive: false, lostFileReceipts: 2 }));
    await openPanel();
    const agent = await screen.findByLabelText(/old file Agent has stopped/);
    expect(screen.queryByTestId("server-transfer-agent-fallback-hint")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Target customer"), { target: { value: "team_b" } });
    fireEvent.click(screen.getByLabelText(/credentials have been rotated/));
    const confirm = screen.getByRole("button", { name: browserT("serverCardActions.transfer.confirm", "en") });
    expect(confirm).toBeDisabled();
    fireEvent.click(agent);
    expect(confirm).toBeEnabled();
  });
});
