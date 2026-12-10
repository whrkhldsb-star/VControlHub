/**
 * S5-P1-2 — "Remove member" deletes the account's server and storage grants and revokes its share links.
 * It was one click on a red button beside the template picker; it now asks first, naming the member.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CustomerMembersDialog } from "../customer-members-dialog";

vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: vi.fn() }));
vi.mock("@/lib/auth/use-gate-route", () => ({ useGateRoute: () => ({ can: () => false }) }));

const template = { id: "identity:viewer", name: "Viewer", isBuiltin: false };
const member = { joinedAt: "2026-01-01T00:00:00.000Z", identityTemplate: template, user: { id: "u_alice", username: "alice", displayName: "Alice Chen", status: "ACTIVE" } };
const customer = { id: "team_a", name: "Acme" } as never;
const deletes = () => vi.mocked(csrfFetch).mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === "DELETE");

function backend(remove: () => Promise<unknown> = async () => ({})) {
	vi.mocked(csrfFetch).mockImplementation(((url: string, init?: { method?: string }) => {
		if (init?.method === "DELETE") return remove();
		if (url.endsWith("/members")) return Promise.resolve({ members: [member] });
		if (url.startsWith("/api/identity-templates")) return Promise.resolve({ templates: [template] });
		return Promise.resolve({ users: [], totalPages: 1 });
	}) as never);
}

async function open(onChanged = vi.fn()) {
	renderWithI18n(<CustomerMembersDialog customer={customer} onClose={vi.fn()} onChanged={onChanged} />, { locale: "en" });
	await screen.findByText("Alice Chen");
	return onChanged;
}

beforeEach(() => vi.clearAllMocks());

describe("CustomerMembersDialog · remove member", () => {
	it("asks before removing, naming the member and what is lost for good", async () => {
		backend();
		await open();
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));
		// Nothing was sent by the click itself.
		expect(deletes()).toHaveLength(0);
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
		expect(deletes()).toHaveLength(0);
		expect(onChanged).not.toHaveBeenCalled();
	});

	it("removes the member once confirmed", async () => {
		backend();
		const onChanged = await open();
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));
		await act(async () => { fireEvent.click(within(screen.getByRole("dialog", { name: /Remove “Alice Chen”/ })).getByRole("button", { name: "Remove" })); });
		expect(deletes()).toHaveLength(1);
		expect(deletes()[0]![0]).toBe("/api/teams/team_a/members/u_alice");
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
