import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { SnippetPicker } from "../snippet-picker";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));
const row = (id: string, osDialect: string) => ({ id, title: id, tags: [], language: "python", osDialect, content: "hostname" });
const picker = (osHint: "WINDOWS" | "LINUX") => <SnippetPicker mode="template" osHint={osHint} onInsert={vi.fn()} />;

it.each(["LINUX", "WINDOWS"] as const)("ranks starters and saved rows by %s without constraining language", async os => {
  const other = os === "LINUX" ? "WINDOWS" : "LINUX";
  vi.mocked(api.get).mockResolvedValue({ snippets: [row("portable", "ANY"), row("other", other), row("match", os)] });
  renderWithI18n(picker(os), { locale: "en" }); fireEvent.click(screen.getByText("Insert snippet"));
  await screen.findByText("match"); expect(api.get).toHaveBeenCalledWith(`/api/snippets?targetOs=${os}`, expect.anything());
  const options = () => within(screen.getByRole("listbox")).getAllByRole("option").map(el => el.textContent!);
  expect(options().at(-1)).toContain("portable"); expect(screen.queryByText("other")).toBeNull();
  const otherStarter = os === "LINUX" ? "Inspect Windows volumes" : "Inspect system resources";
  expect(screen.queryByText(otherStarter)).toBeNull();
  fireEvent.click(screen.getByLabelText("Show all OS")); await screen.findByText("other");
  expect(api.get).toHaveBeenCalledWith(`/api/snippets?targetOs=${os}&showAllOs=true`, expect.anything());
  expect(screen.getByText(otherStarter)).toBeVisible(); expect(options().at(-1)).toContain("other");
  expect(options().findIndex(s => s.includes("match"))).toBeLessThan(options().findIndex(s => s.includes("portable")));
  fireEvent.click(screen.getByLabelText("Show all OS")); expect(screen.queryByText("other")).toBeNull();
});

it("never shows a late result for the previous OS, toggle or query", async () => {
  const replies = new Map<string, (value: unknown) => void>();
  vi.mocked(api.get).mockImplementation(url => new Promise(resolve => replies.set(url, resolve)));
  const { rerender } = renderWithI18n(picker("LINUX"), { locale: "en" }); fireEvent.click(screen.getByText("Insert snippet"));
  const linux = "/api/snippets?targetOs=LINUX", windows = "/api/snippets?targetOs=WINDOWS";
  await waitFor(() => expect(replies.has(linux)).toBe(true)); rerender(picker("WINDOWS"));
  await waitFor(() => expect(replies.has(windows)).toBe(true)); fireEvent.click(screen.getByLabelText("Show all OS"));
  const all = `${windows}&showAllOs=true`; await waitFor(() => expect(replies.has(all)).toBe(true));
  fireEvent.change(screen.getByLabelText("Search snippets"), { target: { value: "latest" } });
  await waitFor(() => expect(replies.has(`${all}&q=latest`)).toBe(true));
  await act(async () => {
    replies.get(`${all}&q=latest`)!({ snippets: [row("latest", "WINDOWS")] });
    for (const key of [linux, windows, all]) replies.get(key)!({ snippets: [row("stale", "ANY")] });
  });
  expect(screen.getByText("latest")).toBeVisible(); expect(screen.queryByText("stale")).toBeNull();
});
