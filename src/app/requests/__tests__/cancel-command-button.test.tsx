import { screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { CancelCommandButton } from "../cancel-command-button";

const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }) }));

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));

describe("CancelCommandButton", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.patch).mockResolvedValue({ command: { id: "cmd1", status: "CANCELLED" } });
  });

  it("confirms cancellation through the command API and refreshes the server-rendered request list", async () => {
    render(<CancelCommandButton commandRequestId="cmd1" commandTitle="Restart nginx" waiting />, { locale: "en" });

    await userEvent.click(screen.getByRole("button", { name: "Withdraw the request: Restart nginx" }));
    const dialog = screen.getByRole("dialog", { name: "Withdraw this request?" });
    expect(dialog).toHaveTextContent("Restart nginx");

    await userEvent.type(screen.getByLabelText("Cancel reason (optional)"), "wrong maintenance window");
    await userEvent.click(within(dialog).getByRole("button", { name: "Withdraw the request" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/commands", {
      action: "cancel", commandRequestId: "cmd1", reason: "wrong maintenance window",
    }));
    expect(refreshMock).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("The request was withdrawn and will not run.");
  });

  it("keeps the dialog open and surfaces API errors distinctly", async () => {
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Current command request has ended, cannot cancel"));
    render(<CancelCommandButton commandRequestId="cmd1" commandTitle="Restart nginx" waiting={false} />, { locale: "en" });

    await userEvent.click(screen.getByRole("button", { name: "Stop the command: Restart nginx" }));
    const dialog = screen.getByRole("dialog", { name: "Stop this command?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop the command" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Current command request has ended, cannot cancel");
    // In the dialog that stays open: it was written under the button on the page, behind it.
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Current command request has ended, cannot cancel");
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
