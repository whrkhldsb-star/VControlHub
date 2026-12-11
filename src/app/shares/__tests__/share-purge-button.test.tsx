import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { SharePurgeButton } from "../share-purge-button";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: vi.fn() }));
const snapshot = { revision: "a".repeat(64), teamId: null, allCustomers: true, customers: 2, links: 3, logs: 7 };
beforeEach(() => { vi.resetAllMocks(); });

it("names all customers and the irreversible loss before accepting consent", async () => {
  const user = userEvent.setup();
  vi.mocked(csrfFetch).mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ deleted: 3 });
  renderWithI18n(<SharePurgeButton />, { locale: "en" });
  await user.click(screen.getByRole("button", { name: /clean up inactive/i }));
  expect(await screen.findByText("Scope: all customers")).toBeVisible();
  expect(screen.getByText(/3 share records and 7 access logs across 2 customers/)).toBeVisible();
  expect(screen.getByText(/cannot be recovered/)).toBeVisible();
  const confirm = screen.getByRole("button", { name: "Delete inactive records" });
  expect(confirm).toBeDisabled();
  expect(csrfFetch).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("checkbox")); await user.click(confirm);
  expect(csrfFetch).toHaveBeenLastCalledWith("/api/share-links?purge=inactive", { method: "DELETE", headers: {
    "x-purge-revision": snapshot.revision, "x-confirm-all-customers": "1",
  } });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

it("shows the selected customer and invalidates a refused preview before allowing a retry", async () => {
  const user = userEvent.setup();
  vi.mocked(csrfFetch).mockResolvedValueOnce({ ...snapshot, teamId: "t", teamName: "Lake studio", allCustomers: false })
    .mockRejectedValueOnce(new Error("The share set changed"));
  renderWithI18n(<SharePurgeButton teamId="t" />, { locale: "en" });
  await user.click(screen.getByRole("button", { name: /clean up inactive/i }));
  expect(await screen.findByText("Lake studio")).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete inactive records" }));
  expect(await screen.findByText("The share set changed")).toBeVisible();
  expect(screen.getByRole("button", { name: "Delete inactive records" })).toBeDisabled();
  expect(refresh).not.toHaveBeenCalled();
});
