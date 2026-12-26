import { useState } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { UserDirectoryField } from "../user-directory-field";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

function Picker({ multiple = false }: { multiple?: boolean }) {
  const [value, setValue] = useState("prior");
  return <UserDirectoryField id="people" label="Recipients" value={value} onChange={setValue} placeholder="Choose" maxSelected={multiple ? 3 : undefined} />;
}

beforeEach(() => {
  vi.mocked(api.get).mockReset().mockImplementation(async url => {
    const query = new URL(String(url), "https://test.invalid").searchParams;
    if (query.get("q")) return { users: [], total: 0 };
    const id = query.get("page") === "2" ? "last" : "first";
    return { users: [{ id, username: id }], total: 101 };
  });
});

it("keeps on-call selections across pages and empty searches, with explicit removal", async () => {
  renderWithI18n(<Picker multiple />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "@first" }));
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: "@last" }));
  expect(screen.getByRole("checkbox", { name: "@first" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "prior" })).toBeChecked();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no match" } });
  expect(await screen.findByText("没有匹配的用户")).toBeVisible();
  expect(api.get).toHaveBeenLastCalledWith("/api/users?pageSize=100&q=no+match", expect.anything());
  expect(screen.getByRole("checkbox", { name: "@last" })).toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "prior" }));
  expect(screen.queryByRole("checkbox", { name: "prior" })).toBeNull();
});

it("keeps the playbook recipient selected when moving to another page", async () => {
  renderWithI18n(<Picker />);
  const input = screen.getByRole("combobox", { name: "Recipients" });
  await screen.findByRole("option", { name: "@first" });
  fireEvent.change(input, { target: { value: "first" } });
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByRole("option", { name: "@last" });
  expect(input).toHaveDisplayValue("@first");
  fireEvent.change(input, { target: { value: "last" } });
  expect(input).toHaveValue("last");
});

it("preserves manual edits when retrying a failed directory", async () => {
  vi.mocked(api.get).mockRejectedValueOnce(new Error("offline"));
  renderWithI18n(<Picker multiple />);
  fireEvent.change(await screen.findByRole("textbox", { name: "Recipients" }), { target: { value: "a,b，a" } });
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("checkbox", { name: "a" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "b" })).toBeChecked();
});
