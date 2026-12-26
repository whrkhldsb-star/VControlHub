import { useState } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ServerTargetPicker, type ServerTarget } from "@/components/command/server-target-picker";
import { DirectCommandComposer } from "@/components/command/direct-command-composer";

const load = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/command/inventory-actions", () => ({ loadServerOperationTargets: load }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn(async () => ({ preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: false } })) } }));

const row = (id: string, available: boolean, reason: ServerTarget["reason"] = null): ServerTarget =>
  ({ id, name: id, host: `${id}.local`, enabled: true, operatingSystem: "LINUX", available, reason });
// Listed by name, as the inventory returns them: the offline ones in between.
const rows = [row("alpha", true), row("bravo", false, "recently-offline"), row("charlie", true), row("delta", false, "ssh-not-ready")];

function Picker({ kind = "command", initial = [] }: { kind?: "command" | "batch"; initial?: ServerTarget[] }) {
  const [selected, setSelected] = useState<ServerTarget[]>(initial);
  return <ServerTargetPicker kind={kind} selected={selected} onChange={setSelected} />;
}
const names = () => screen.getAllByRole("checkbox").map((box) => box.closest("label")?.querySelector(".font-medium")?.textContent);

beforeEach(() => {
  load.mockReset().mockResolvedValue({ rows, total: rows.length, page: 1, pageSize: 24, enabledCount: rows.length });
});

it("lists the servers a command can reach first and folds the others into one row with their reasons", async () => {
  renderWithI18n(<Picker />);
  await screen.findByRole("checkbox", { name: /alpha/ });
  expect(names().slice(0, 2)).toEqual(["alpha", "charlie"]);
  const fold = screen.getByText("2 台暂不可用").closest("details")!;
  expect(fold).not.toHaveAttribute("open");
  expect(screen.getByRole("checkbox", { name: /bravo/ })).not.toBeVisible();
  fireEvent.click(screen.getByText("2 台暂不可用"));
  expect(fold).toHaveAttribute("open");
  expect(screen.getByRole("checkbox", { name: /bravo/ })).toBeDisabled();
  expect(screen.getByText(/明确离线/)).toBeVisible();
});

it("keeps a chosen server that cannot be reached out of the fold, first, with its reason", async () => {
  renderWithI18n(<Picker initial={[rows[3]!]} />);
  await screen.findByRole("checkbox", { name: /alpha/ });
  expect(names().slice(0, 3)).toEqual(["delta", "alpha", "charlie"]);
  expect(screen.getByRole("checkbox", { name: /delta/ })).toBeVisible();
  expect(screen.getByText(/还没有可用的 SSH 登录/)).toBeVisible();
  expect(screen.getByText("1 台暂不可用").closest("details")).not.toHaveAttribute("open");
});

it("keeps every server in place for a batch edit, which takes them all", async () => {
  renderWithI18n(<Picker kind="batch" />);
  await screen.findByRole("checkbox", { name: /alpha/ });
  expect(names()).toEqual(["alpha", "bravo", "charlie", "delta"]);
  expect(screen.queryByText(/暂不可用/)).toBeNull();
});

it("folds them on the commands page too, leaving out a server named in the address", () => {
  const servers = rows.map(({ id, name, host, available, reason }) => ({ id, name, host, available, reason }));
  const { unmount } = renderWithI18n(<DirectCommandComposer servers={servers} allowDirectExecution initial={{ serverIds: [] }} />, { locale: "en" });
  expect(screen.getByText("2 servers unavailable for now").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByLabelText(/bravo/)).not.toBeVisible();
  unmount();
  renderWithI18n(<DirectCommandComposer servers={servers} allowDirectExecution initial={{ serverIds: ["bravo"] }} />, { locale: "en" });
  expect(screen.getByText("1 server unavailable for now")).toBeInTheDocument();
  expect(screen.getByLabelText(/bravo/)).toBeVisible();
  expect(screen.getByLabelText(/bravo/)).not.toBeChecked();
});
