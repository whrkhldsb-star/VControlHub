import { useState } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";

const load = vi.hoisted(() => vi.fn());
vi.mock("@/components/command/inventory-actions", () => ({ loadServerOperationTargets: load }));
const rows: ServerTarget[] = Array.from({ length: 25 }, (_, i) => ({ id: `node-${i}`, name: `Node ${i}`, host: `host-${i}`, enabled: true, operatingSystem: "LINUX", available: true, reason: null }));
function Harness({ submit = vi.fn() }: { submit?: () => void }) {
  const [selected, setSelected] = useState<ServerTarget[]>([]);
  return <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <ServerTargetPicker kind="command" selected={selected} onChange={setSelected} />
    <output data-testid="selection">{selected.map((row) => row.id).join(",")}</output>
  </form>;
}
beforeEach(() => {
  load.mockReset().mockImplementation(async (_kind, query) => ({
    rows: query.query ? rows.slice(24) : query.page === 2 ? rows.slice(24) : rows.slice(0, 24),
    total: query.query ? 1 : 25, page: query.page, pageSize: 24, enabledCount: 25,
  }));
});
it("retains selections across pages and limits select-page to the current slice", async () => {
  renderWithI18n(<Harness />);
  await screen.findByRole("checkbox", { name: /Node 0\s*host-0/ });
  fireEvent.click(screen.getByRole("button", { name: "选择本页" }));
  expect(screen.getByTestId("selection").textContent?.split(",")).toHaveLength(24);
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Node 24\s*host-24/ }));
  expect(screen.getByTestId("selection").textContent?.split(",")).toHaveLength(25);
  fireEvent.click(screen.getByRole("button", { name: "上一页" }));
  expect(await screen.findByRole("checkbox", { name: /Node 0\s*host-0/ })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "取消本页选择" }));
  expect(screen.getByTestId("selection")).toHaveTextContent("node-24");
});
it("searches with Enter without submitting the surrounding command form", async () => {
  const submit = vi.fn();
  renderWithI18n(<Harness submit={submit} />);
  await screen.findByRole("checkbox", { name: /Node 0\s*host-0/ });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "host-24" } });
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
  await screen.findByRole("checkbox", { name: /Node 24\s*host-24/ });
  expect(load).toHaveBeenLastCalledWith("command", { query: "host-24", page: 1 });
  expect(submit).not.toHaveBeenCalled();
});
it("lets an operator review and remove a server outside the search without losing the search", async () => {
  renderWithI18n(<Harness />);
  fireEvent.click(await screen.findByRole("checkbox", { name: /Node 0\s*host-0/ }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "host-24" } });
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("checkbox", { name: /Node 24\s*host-24/ }));
  expect(screen.getByText("已选服务器中有 1 台不在当前页。")).toBeVisible();
  fireEvent.click(screen.getByText("核对已选服务器"));
  fireEvent.click(screen.getByRole("button", { name: "从选择中移除 Node 0（host-0）" }));
  expect(screen.getByTestId("selection")).toHaveTextContent(/^node-24$/);
  expect(screen.getByRole("searchbox")).toHaveValue("host-24");
  expect(screen.queryByText(/不在当前页/)).toBeNull();
});
it("names SSH as the channel and allows selection when the Agent is offline", async () => {
  load.mockResolvedValueOnce({ rows: [{ ...rows[0], reason: "ssh-fallback" }], total: 1, page: 1, pageSize: 24 });
  renderWithI18n(<Harness />);
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(screen.getByText(/命令将通过 SSH 执行/)).toBeVisible();
  expect(screen.getByTestId("selection")).toHaveTextContent("node-0");
});
it("offers a retry after loading fails", async () => {
  load.mockRejectedValueOnce(new Error("temporary"));
  renderWithI18n(<Harness />);
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: /重试/ }));
  await waitFor(() => expect(screen.getAllByRole("checkbox")).toHaveLength(24));
});

it("links an incomplete target to the exact server without selecting it", async () => {
  load.mockResolvedValueOnce({ rows: [{ ...rows[0], available: false, reason: "setup-incomplete" }], total: 1, page: 1, pageSize: 24 });
  renderWithI18n(<Harness />);
  expect(await screen.findByRole("checkbox")).toBeDisabled();
  expect(screen.getByRole("link")).toHaveAttribute("href", "/servers?serverId=node-0");
});
