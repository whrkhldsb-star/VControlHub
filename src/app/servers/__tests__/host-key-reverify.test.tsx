/**
 * S2-P1-1 — "Re-verify host fingerprint" on a server card, and S2-P1-3 — the create forms name their customer.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const actions = vi.hoisted(() => ({ reverifyServerHostKeyAction: vi.fn(), createSshKeyAction: vi.fn() }));
vi.mock("../actions", () => actions);
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));

import { CreateTargetCustomerField } from "../create-target-customer";
import { HostKeyComparison, ServerHostKeyReverify } from "../server-host-key-reverify";
import { SshKeyCreateForm } from "../ssh-key-create-form";

const OLD = "SHA256:" + "A".repeat(43);
const NEW = "SHA256:" + "B".repeat(43);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => vi.clearAllMocks());

describe("ServerHostKeyReverify", () => {
	it("probes on the first click and shows the old and the new fingerprint side by side", async () => {
		actions.reverifyServerHostKeyAction.mockResolvedValue({ hostKeySha256: NEW, previousHostKeySha256: OLD });
		renderWithI18n(<ServerHostKeyReverify serverId="srv_1" />, { locale: "en" });
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Re-verify host fingerprint" })); });
		await settle();

		const sent = actions.reverifyServerHostKeyAction.mock.calls[0]![1] as FormData;
		expect(sent.get("serverId")).toBe("srv_1");
		expect(sent.get("approvedHostKeySha256")).toBeNull();

		expect(await screen.findByText("SSH host fingerprint changed")).toBeInTheDocument();
		const comparison = screen.getByTestId("host-key-comparison");
		expect(comparison).toHaveTextContent("Saved fingerprint (old)");
		expect(comparison).toHaveTextContent(OLD);
		expect(comparison).toHaveTextContent("Fingerprint presented now (new)");
		expect(comparison).toHaveTextContent(NEW);
		// The confirmation is an explicit, required tick — not pre-checked.
		const confirm = screen.getByRole("checkbox", { name: /verified the new fingerprint/ });
		expect(confirm).toBeRequired();
		expect(confirm).not.toBeChecked();
		expect(screen.getByRole("button", { name: "Confirm and trust new fingerprint" })).toBeInTheDocument();
	});

	it("sends the presented fingerprint with the ticked confirmation, then refreshes", async () => {
		actions.reverifyServerHostKeyAction
			.mockResolvedValueOnce({ hostKeySha256: NEW, previousHostKeySha256: OLD })
			.mockResolvedValueOnce({ success: "New host fingerprint trusted; 1 bound storage node updated with it." });
		renderWithI18n(<ServerHostKeyReverify serverId="srv_1" />, { locale: "en" });
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Re-verify host fingerprint" })); });
		await settle();
		fireEvent.click(await screen.findByRole("checkbox", { name: /verified the new fingerprint/ }));
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm and trust new fingerprint" })); });
		await settle();

		const sent = actions.reverifyServerHostKeyAction.mock.calls[1]![1] as FormData;
		expect(sent.get("approvedHostKeySha256")).toBe(NEW);
		expect(sent.get("confirmHostKey")).toBe("on");
		expect(await screen.findByText(/New host fingerprint trusted/)).toBeInTheDocument();
		expect(screen.queryByTestId("host-key-comparison")).not.toBeInTheDocument();
		expect(refresh).toHaveBeenCalled();
	});

	it("can be backed out of without trusting anything", async () => {
		actions.reverifyServerHostKeyAction.mockResolvedValue({ hostKeySha256: NEW, previousHostKeySha256: OLD });
		renderWithI18n(<ServerHostKeyReverify serverId="srv_1" />, { locale: "en" });
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Re-verify host fingerprint" })); });
		await settle();
		fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(screen.queryByTestId("host-key-comparison")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Re-verify host fingerprint" })).toBeInTheDocument();
		expect(actions.reverifyServerHostKeyAction).toHaveBeenCalledTimes(1);
	});

	it("shows only the presented fingerprint on first contact", () => {
		renderWithI18n(<HostKeyComparison current={NEW} />, { locale: "en" });
		const comparison = screen.getByTestId("host-key-comparison");
		expect(comparison).toHaveTextContent(NEW);
		expect(comparison).not.toHaveTextContent("Saved fingerprint (old)");
	});
});

describe("create forms name their customer", () => {
	it("shows the customer and sends the id the tab was rendered with", () => {
		const { container } = renderWithI18n(<CreateTargetCustomerField target={{ teamId: "team_a", name: "Acme" }} />, { locale: "en" });
		expect(screen.getByTestId("create-target-customer")).toHaveTextContent("Will be created under customer");
		expect(screen.getByTestId("create-target-customer")).toHaveTextContent("Acme");
		expect(container.querySelector<HTMLInputElement>('input[name="expectedTeamId"]')!.value).toBe("team_a");
	});

	it("warns when no customer is selected, and still sends that fact", () => {
		const { container } = renderWithI18n(<CreateTargetCustomerField target={{ teamId: null, name: null }} />, { locale: "en" });
		expect(screen.getByTestId("create-target-customer")).toHaveTextContent("No customer is selected");
		expect(container.querySelector<HTMLInputElement>('input[name="expectedTeamId"]')!.value).toBe("");
	});

	it("is part of the SSH key form, and absent where the page gave no customer", () => {
		const withTarget = renderWithI18n(<SshKeyCreateForm targetCustomer={{ teamId: "team_a", name: "Acme" }} />, { locale: "en" });
		expect(withTarget.container.querySelector('form input[name="expectedTeamId"]')).not.toBeNull();
		expect(screen.getByTestId("create-target-customer")).toHaveTextContent("Acme");
		withTarget.unmount();
		const without = renderWithI18n(<SshKeyCreateForm />, { locale: "en" });
		expect(without.container.querySelector('input[name="expectedTeamId"]')).toBeNull();
	});
});
