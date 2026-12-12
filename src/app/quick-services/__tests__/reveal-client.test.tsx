/**
 * S2-P1-2 — the reveal panel: copyable fields, a clickable access URL, the time left, a retry that uses
 * nothing up, the token out of the address bar, and deletion only on "I have saved these credentials".
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { copyText } from "@/lib/ui/clipboard";
import { InstallReveal, remainingParts } from "../reveal-client";

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));
vi.mock("@/lib/ui/clipboard", () => ({ copyText: vi.fn(async () => true) }));

const REF = "3f2c1b5e-8a4d-4c1e-9b7a-2d6f0e1c3a45";
const notice = {
	accessUrl: "http://203.0.113.7:9000/",
	credentials: [{ label: "Account", value: "minioadmin" }, { label: "Initial password", value: "s3cret-value" }],
	notes: ["Rotate the root user after first login."],
};
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const panel = () => renderWithI18n(<InstallReveal token={REF} slug="minio" serverId="srv_1" />, { locale: "en" });

beforeEach(() => {
	vi.clearAllMocks();
	window.history.replaceState(null, "", `/quick-services?reveal=${REF}&service=minio&server=srv_1`);
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("remainingParts", () => {
	it("rounds up to whole minutes and ends at the deadline", () => {
		const now = Date.parse("2026-12-08T10:00:00.000Z");
		// 23 h 59 min 30 s left reads as the full day, not as "23 h 60 min".
		expect(remainingParts("2026-12-09T09:59:30.000Z", now)).toEqual({ hours: 24, minutes: 0 });
		expect(remainingParts("2026-12-08T11:30:00.000Z", now)).toEqual({ hours: 1, minutes: 30 });
		expect(remainingParts("2026-12-08T10:00:20.000Z", now)).toEqual({ hours: 0, minutes: 1 });
		expect(remainingParts("2026-12-08T09:59:00.000Z", now)).toBeNull();
		expect(remainingParts(null, now)).toBeNull();
		expect(remainingParts("garbage", now)).toBeNull();
	});
});

describe("InstallReveal", () => {
	it("takes the token out of the address bar and keeps the server it belongs to", () => {
		panel();
		expect(window.location.search).toBe("?server=srv_1");
		expect(screen.getByRole("button", { name: "Show initial sign-in details" })).toBeInTheDocument();
	});

	it("shows copyable fields, a clickable access URL and the time left", async () => {
		vi.mocked(api.patch).mockResolvedValueOnce({ notice, expiresAt: inHours(23.5) });
		panel();
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show initial sign-in details" })); });
		expect(api.patch).toHaveBeenCalledWith("/api/quick-services/minio",
			{ action: "reveal", ref: REF, serverId: "srv_1" }, { cache: "no-store" });

		const link = screen.getByRole("link", { name: notice.accessUrl });
		expect(link).toHaveAttribute("href", notice.accessUrl);
		expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
		expect(screen.getByText("s3cret-value")).toBeInTheDocument();
		expect(screen.getByText(/Available for another 23 h 30 min\./)).toBeInTheDocument();
		expect(screen.getByText("Rotate the root user after first login.")).toBeInTheDocument();

		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy Initial password" })); });
		expect(copyText).toHaveBeenCalledWith("s3cret-value");
		expect(screen.getByRole("button", { name: "Copy Initial password" })).toHaveTextContent("Copied");
	});

	it("can be hidden and shown again: nothing is used up by looking", async () => {
		vi.mocked(api.patch).mockResolvedValue({ notice, expiresAt: inHours(20) });
		panel();
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show initial sign-in details" })); });
		fireEvent.click(screen.getByRole("button", { name: "Hide sign-in details" }));
		expect(screen.queryByText("s3cret-value")).not.toBeInTheDocument();
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show initial sign-in details" })); });
		expect(screen.getByText("s3cret-value")).toBeInTheDocument();
		expect(api.patch).toHaveBeenCalledTimes(2);
		expect(vi.mocked(api.patch).mock.calls.map(([, body]) => body)).toEqual([
			expect.objectContaining({ action: "reveal" }),
			expect.objectContaining({ action: "reveal" }),
		]);
	});

	it("keeps the server's reason after a failed request and offers a retry", async () => {
		// It used to say "unavailable, already viewed, or expired" for any failure and never ask again.
		vi.mocked(api.patch).mockRejectedValueOnce(new ApiError(503, { message: "The database is restarting, try again shortly" }));
		panel();
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show initial sign-in details" })); });
		expect(screen.getByText("The database is restarting, try again shortly")).toBeInTheDocument();

		vi.mocked(api.patch).mockResolvedValueOnce({ notice, expiresAt: inHours(20) });
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
		expect(screen.getByText("s3cret-value")).toBeInTheDocument();
		expect(screen.queryByText("The database is restarting, try again shortly")).not.toBeInTheDocument();
	});

	it("deletes the details only after “I have saved these credentials” is confirmed", async () => {
		vi.mocked(api.patch).mockResolvedValueOnce({ notice, expiresAt: inHours(20) });
		panel();
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Show initial sign-in details" })); });
		fireEvent.click(screen.getByRole("button", { name: "I have saved these credentials" }));
		const dialog = within(screen.getByRole("dialog"));
		expect(dialog.getByText(/deleted for good and cannot be shown again/)).toBeInTheDocument();
		// Backing out keeps everything.
		fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
		expect(api.patch).toHaveBeenCalledOnce();
		expect(screen.getByText("s3cret-value")).toBeInTheDocument();

		vi.mocked(api.patch).mockResolvedValueOnce({ acknowledged: true });
		fireEvent.click(screen.getByRole("button", { name: "I have saved these credentials" }));
		await act(async () => { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Saved, delete this copy" })); });
		expect(api.patch).toHaveBeenNthCalledWith(2, "/api/quick-services/minio",
			{ action: "reveal_ack", ref: REF, serverId: "srv_1" }, { cache: "no-store" });
		await waitFor(() => expect(screen.getByText(/Confirmed as saved/)).toBeInTheDocument());
		expect(screen.queryByText("s3cret-value")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Show initial sign-in details" })).not.toBeInTheDocument();
	});

	it("keeps the token when the page re-renders without it, and renders nothing without one", () => {
		const view = panel();
		// The address no longer carries the token: a server re-render passes null.
		view.rerender(<InstallReveal token={null} slug={null} serverId="srv_1" />);
		expect(screen.getByRole("button", { name: "Show initial sign-in details" })).toBeInTheDocument();
		view.unmount();
		renderWithI18n(<InstallReveal token={null} slug={null} serverId={null} />, { locale: "en" });
		expect(screen.queryByTestId("install-reveal")).not.toBeInTheDocument();
	});
});
