/**
 * "Remove member" deletes the account's server and storage grants and revokes its share links.
 * It was one click on a red button beside the template picker; it now asks first, naming the member.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CustomerMembersDialog } from "../customer-members-dialog";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/lib/auth/use-gate-route", () => ({ useGateRoute: () => ({ can: () => false }) }));

const template = { id: "identity:viewer", name: "Viewer", isBuiltin: false };
const member = { joinedAt: "2026-01-01T00:00:00.000Z", identityTemplate: template, user: { id: "u_alice", username: "alice", displayName: "Alice Chen", status: "ACTIVE" } };
const customer = { id: "team_a", name: "Acme" } as never;

function backend(remove: () => Promise<void> = async () => undefined) {
  vi.mocked(api.delete).mockImplementation(remove);
  vi.mocked(api.get).mockImplementation((url) => {
    if (url.endsWith("/members")) return Promise.resolve({ members: [member] });
    if (url.startsWith("/api/identity-templates")) return Promise.resolve({ templates: [
      template,
      { id: "custom", name: "Support", isBuiltin: false, permissions: ["ticket:manage", "role:manage"] },
    ] });
    return Promise.resolve({ users: [], totalPages: 1 });
  });
}

async function open(onChanged = vi.fn()) {
  renderWithI18n(<CustomerMembersDialog customer={customer} onClose={vi.fn()} onChanged={onChanged} />, { locale: "en" });
  await screen.findByText("Alice Chen");
  return onChanged;
}

beforeEach(() => vi.clearAllMocks());

it("offers to retry a failed roster without claiming there are no members or unassigned accounts", async () => {
  backend();
  vi.mocked(api.get).mockRejectedValueOnce(new Error("Directory unavailable"));
  renderWithI18n(<CustomerMembersDialog customer={customer} onClose={vi.fn()} onChanged={vi.fn()} />, { locale: "en" });
  expect(await screen.findByRole("alert")).toHaveTextContent("Directory unavailable");
  expect(screen.queryByText("This customer has no accounts yet.")).not.toBeInTheDocument();
  expect(screen.queryByText("No accounts without a customer.")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Alice Chen")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("keeps both close buttons disabled until the member change finishes", async () => {
  backend();
  const update = Promise.withResolvers<unknown>();
  vi.mocked(api.patch).mockReturnValueOnce(update.promise);
  const onChanged = await open();
  fireEvent.change(screen.getByLabelText("Identity template"), { target: { value: "custom" } });
  fireEvent.click(screen.getByRole("button", { name: /Apply .*@alice/ }));
  const closeButtons = screen.getAllByRole("button", { name: "Close" });
  expect(closeButtons).toHaveLength(2);
  for (const button of closeButtons) expect(button).toBeDisabled();
  await act(async () => { update.resolve({}); });
  expect(onChanged).toHaveBeenCalledOnce();
  for (const button of closeButtons) expect(button).toBeEnabled();
});

it("shows the selected template's customer grants and base access before applying it", async () => {
  backend();
  await open();
  const picker = screen.getByLabelText("Identity template");
  fireEvent.change(picker, { target: { value: "custom" } });
  expect(screen.getByText(/Handle all tickets for this customer and manage external/)).toBeVisible();
  expect(screen.getByText("View users")).toBeVisible();
  expect(screen.getByText("View customer")).toBeVisible();
  expect(screen.queryByText("Manage roles")).not.toBeInTheDocument();
  fireEvent.change(picker, { target: { value: template.id } });
  expect(screen.queryByText(/Handle all tickets/)).not.toBeInTheDocument();
});

describe("CustomerMembersDialog · remove member", () => {
  it("asks before removing, naming the member and what is lost for good", async () => {
    backend();
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    // Nothing was sent by the click itself.
    expect(api.delete).not.toHaveBeenCalled();
    const confirm = within(screen.getByRole("dialog", { name: /Remove “Alice Chen” from this customer\?/ }));
    expect(confirm.getByText(/@alice will be removed from “Acme”/)).toBeInTheDocument();
    expect(confirm.getByText(/server and storage grants in this customer are deleted/)).toBeInTheDocument();
    expect(confirm.getByText(/share links they created are revoked, permanently/)).toBeInTheDocument();
  });

  it("removes nothing when the confirmation is cancelled", async () => {
    backend();
    const onChanged = await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: /Remove “Alice Chen”/ })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /Remove “Alice Chen”/ })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("removes the member once confirmed", async () => {
    backend();
    const onChanged = await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => { fireEvent.click(within(screen.getByRole("dialog", { name: /Remove “Alice Chen”/ })).getByRole("button", { name: "Remove" })); });
    expect(api.delete).toHaveBeenCalledOnce();
    expect(api.delete).toHaveBeenCalledWith("/api/teams/team_a/members/u_alice");
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog", { name: /Remove “Alice Chen”/ })).not.toBeInTheDocument();
  });

  it("keeps the confirmation open with the reason when the removal is refused", async () => {
    backend(() => Promise.reject(new ApiError(409, { message: "This account still owns running jobs" })));
    const onChanged = await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => { fireEvent.click(within(screen.getByRole("dialog", { name: /Remove “Alice Chen”/ })).getByRole("button", { name: "Remove" })); });
    expect(within(screen.getByRole("dialog", { name: /Remove “Alice Chen”/ })).getByText("This account still owns running jobs")).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
