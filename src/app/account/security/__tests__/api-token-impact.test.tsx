/**
 * Signing out everywhere and turning the second factor on or off also revoke the API tokens the
 * account created. The confirmations now name how many, instead of an integration finding out by failing.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { SignOutAllDevices } from "../sign-out-all-devices";
import { AccountTwoFactorSettings } from "../two-factor-settings";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));
vi.mock("@/components/two-factor-settings", () => ({
  TwoFactorSettings: ({ enabled }: { enabled: boolean }) => <div data-testid="two-factor-card">{enabled ? "on" : "off"}</div>,
}));

beforeEach(() => vi.clearAllMocks());

describe("SignOutAllDevices", () => {
  it("names the API tokens it will revoke before asking for confirmation", async () => {
    renderWithI18n(<SignOutAllDevices activeApiTokens={3} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByTestId("signout-all-token-impact")).toHaveTextContent("This will also revoke the 3 active API tokens this account created.");
    expect(api.post).not.toHaveBeenCalled();

    vi.mocked(api.post).mockResolvedValueOnce({ success: true, revokedApiTokens: 3 });
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Sign out everywhere" })); });
    expect(api.post).toHaveBeenCalledWith("/api/auth/signout-all");
    await waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
  });

  it("words a single token in the singular and says so when there is none", () => {
    const one = renderWithI18n(<SignOutAllDevices activeApiTokens={1} />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    expect(screen.getByTestId("signout-all-token-impact")).toHaveTextContent("the 1 active API token this account created");
    one.unmount();
    renderWithI18n(<SignOutAllDevices />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    expect(screen.getByTestId("signout-all-token-impact")).toHaveTextContent("no active API tokens");
  });
});

describe("AccountTwoFactorSettings", () => {
  it("says what turning two-factor off costs while tokens exist", () => {
    renderWithI18n(<AccountTwoFactorSettings enabled activeApiTokens={2} />, { locale: "en" });
    expect(screen.getByTestId("two-factor-card")).toHaveTextContent("on");
    const impact = screen.getByTestId("two-factor-api-token-impact");
    expect(impact).toHaveTextContent("Turning off two-factor authentication");
    expect(impact).toHaveTextContent("revoke the 2 active API tokens");
    // Recovery codes are named as the action that leaves them alone.
    expect(impact).toHaveTextContent("Regenerating recovery codes does not affect API tokens.");
  });

  it("says the same for turning it on, and nothing when there are no tokens", () => {
    const enabling = renderWithI18n(<AccountTwoFactorSettings enabled={false} activeApiTokens={1} />, { locale: "en" });
    expect(screen.getByTestId("two-factor-api-token-impact")).toHaveTextContent("Turning on two-factor authentication");
    enabling.unmount();
    renderWithI18n(<AccountTwoFactorSettings enabled activeApiTokens={0} />, { locale: "en" });
    expect(screen.queryByTestId("two-factor-api-token-impact")).not.toBeInTheDocument();
  });
});
