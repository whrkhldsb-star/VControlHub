import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { SharePurgeButton } from "../share-purge-button";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), delete: vi.fn() } }));
const snapshot = { revision: "a".repeat(64), teamId: null, allCustomers: true, customers: 2, links: 3, logs: 7 };
beforeEach(() => { vi.resetAllMocks(); });

it("names all customers and the irreversible loss before accepting consent", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockResolvedValueOnce(snapshot);
  vi.mocked(api.delete).mockResolvedValueOnce({ deleted: 3 });
  renderWithI18n(<SharePurgeButton />, { locale: "en" });
  await user.click(screen.getByRole("button", { name: /clean up inactive/i }));
  expect(await screen.findByText("Scope: all customers")).toBeVisible();
  expect(screen.getByText(/3 share records and 7 access logs across 2 customers/)).toBeVisible();
  expect(screen.getByText(/cannot be recovered/)).toBeVisible();
  const confirm = screen.getByRole("button", { name: "Delete inactive records" });
  expect(confirm).toBeDisabled();
  expect(api.get).toHaveBeenCalledOnce();
  expect(api.delete).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox")); await user.click(confirm);
  expect(api.delete).toHaveBeenLastCalledWith("/api/share-links?purge=inactive", { headers: {
    "x-purge-revision": snapshot.revision, "x-confirm-all-customers": "1",
  } });
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

it("shows the selected customer and invalidates a refused preview before allowing a retry", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockResolvedValueOnce({ ...snapshot, teamId: "t", teamName: "Lake studio", allCustomers: false });
  vi.mocked(api.delete).mockRejectedValueOnce(new Error("The share set changed"));
  renderWithI18n(<SharePurgeButton teamId="t" />, { locale: "en" });
  await user.click(screen.getByRole("button", { name: /clean up inactive/i }));
  expect(await screen.findByText("Lake studio")).toBeVisible();
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete inactive records" }));
  expect(await screen.findByText("The share set changed")).toBeVisible();
  expect(screen.getByRole("button", { name: "Delete inactive records" })).toBeDisabled();
  expect(refresh).not.toHaveBeenCalled();
});
