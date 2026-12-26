import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { t } from "@/lib/i18n/translations";
import CommandsPage from "../page";

const mocks = vi.hoisted(() => ({ perms: new Set<string>(), detail: vi.fn(), servers: vi.fn() }));
vi.mock("next/navigation", async original => ({
  ...await original<typeof import("next/navigation")>(),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/http/api-client", () => ({
  api: {
    post: async (url: string) => {
      if (url !== "/api/commands/preview") throw Error(url);
      return { preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: false } };
    },
  },
}));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: () => ({ userId: "me" }) }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: (_: unknown, permission: string) => mocks.perms.has(permission) }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: mocks.servers } } }));
vi.mock("@/lib/auth/team-scope", () => ({ serverTeamWhere: () => ({}), isGlobalTeamManager: () => false }));
vi.mock("@/lib/command/service", async () => ({
  getCommandRequestDetailForViewer: mocks.detail,
  listCommandTargetOptions: (await import("@/lib/command/request-submission")).listCommandTargetOptions,
}));
vi.mock("@/lib/snippet/service", () => ({ getSnippet: vi.fn(), snippetViewer: vi.fn() }));
vi.mock("@/lib/i18n/translations", async importOriginal => ({ ...await importOriginal<object>(), getServerLocale: () => "en" }));
beforeEach(() => { vi.clearAllMocks(); mocks.perms.clear(); mocks.servers.mockResolvedValue([]); });

it.each([true, false])("shows the next step for an empty inventory according to server:write (%s)", async canAdd => {
  mocks.perms.add("server:read");
  if (canAdd) mocks.perms.add("server:write");
  renderWithI18n(await CommandsPage({}), { locale: "en" });
  expect(screen.getByText("No servers to select yet")).toBeVisible();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Select all enabled servers" })).toBeNull();
  expect(screen.queryByText("No matching servers")).toBeNull();
  expect(screen.queryByText("Select at least one target server.")).toBeNull();
  const add = screen.queryByRole("link", { name: "Add server" });
  if (canAdd) expect(add).toHaveAttribute("href", "/servers#servers-create");
  else {
    expect(add).toBeNull();
    expect(screen.getByText(/Ask your customer administrator to assign/)).toBeVisible();
  }
});

it("links an unavailable command target to its inventory row outside the selection label", async () => {
  mocks.perms.add("server:read");
  const server = { host: "server.local", enabled: true, operatingSystem: "LINUX", onboardingStatus: "READY", connectionType: "SSH_KEY", sshKeyId: "key", hostKeySha256: "pinned" };
  mocks.servers.mockResolvedValue([
    { ...server, id: "ready", name: "Available server" },
    { ...server, id: "fallback", name: "Fallback server", managementMode: "AGENT", connectionType: "PASSWORD", password: "configured", hostKeySha256: "pinned" },
    { ...server, id: "disabled", name: "Disabled server", enabled: false },
    { ...server, id: "draft/1", name: "Draft server", onboardingStatus: "DRAFT" },
    { ...server, id: "unpinned", name: "Unpinned server", hostKeySha256: null },
    { ...server, id: "quiet", name: "Quiet agent server", managementMode: "AGENT", hostKeySha256: null, agentLastSeenAt: new Date(Date.now() - 60 * 60_000) },
  ]);
  renderWithI18n(await CommandsPage({}), { locale: "en" });
  // The ones it cannot reach wait in one row, opened here to read their reasons.
  fireEvent.click(screen.getByText("4 servers unavailable for now"));
  expect(screen.getByRole("checkbox", { name: /Available server/ })).toBeEnabled();
  expect(screen.getByRole("checkbox", { name: /Fallback server/ })).toBeEnabled();
  expect(screen.getByText(t("serversPage.command.sshFallback", "en"))).toBeVisible();
  expect(screen.getAllByText("Available")).toHaveLength(1);
  expect(screen.getByRole("checkbox", { name: /Disabled server/ })).toBeDisabled();
  expect(screen.getByText(t("serverOverviewCard.disabled", "en"))).toBeVisible();
  expect(screen.getByRole("checkbox", { name: /Draft server/ })).toBeDisabled();
  // Dispatch refuses a direct node without a pinned host key, so the picker does not offer it either.
  expect(screen.getByRole("checkbox", { name: /Unpinned server/ })).toBeDisabled();
  expect(screen.getByText(t("serversPage.command.sshNotReady", "en"))).toBeVisible();
  // An Agent node whose Agent went quiet, with no SSH login to take over, is refused for that reason, not for a probe.
  expect(screen.getByRole("checkbox", { name: /Quiet agent server/ })).toBeDisabled();
  expect(screen.getByText(t("serversPage.command.agentOfflineNoSsh", "en"))).toBeVisible();
  expect(screen.queryByText(t("serversPage.command.nodeRecentlyOffline", "en"))).toBeNull();
  const inventoryLinks = screen.getAllByRole("link", { name: t("serversPage.create.viewInventory", "en") });
  expect(inventoryLinks.map(link => link.getAttribute("href"))).toEqual(["/servers?serverId=draft%2F1", "/servers?serverId=unpinned", "/servers?serverId=quiet"]);
  for (const link of inventoryLinks) expect(link.closest("label")).toBeNull();
});

it.each(["hidden", "missing", "no command:read"])("refuses rerun prefill for %s", async condition => {
  mocks.perms.add("server:read"); if (condition !== "no command:read") mocks.perms.add("command:read");
  mocks.detail.mockResolvedValue(condition === "missing" ? null : { commandHidden: true, command: "hidden sentinel", title: "secret title" });
  renderWithI18n(await CommandsPage({ searchParams: Promise.resolve({ fromRequestId: "original" }) }), { locale: "en" });
  expect(screen.getByText(condition === "hidden" ? /body is hidden/ : /original request is unavailable/)).toBeVisible();
  expect(screen.getByLabelText("Command")).toHaveValue(""); expect(screen.queryByDisplayValue("secret title")).toBeNull();
  expect(mocks.detail).toHaveBeenCalledTimes(condition === "no command:read" ? 0 : 1);
});
it.each(["requested", "unknown"])("keeps review selected and shows the previous comment for a rejected %s request", async approvalReason => {
  mocks.perms.add("server:read");
  mocks.perms.add("command:read");
  mocks.perms.add("command:execute");
  mocks.detail.mockResolvedValue({
    command: "whoami", title: "Check", status: "REJECTED", approvalReason, targets: [],
    latestApproval: { approved: false, comment: "Check the change window first." },
  });
  renderWithI18n(await CommandsPage({ searchParams: Promise.resolve({ fromRequestId: "original" }) }), { locale: "en" });
  expect(screen.getByLabelText("Request peer review")).toBeChecked();
  expect(screen.getByText("Check the change window first.")).toBeVisible();
  expect(await screen.findByText("Will queue for approval")).toBeVisible();
  expect(screen.getByRole("button", { name: "Request approval" })).toBeDisabled();
});

it("takes over only the servers where the command failed when asked for them", async () => {
  mocks.perms.add("server:read"); mocks.perms.add("command:read"); mocks.perms.add("command:execute");
  const server = (id: string, name: string) => ({ id, name, host: `${id}.local`, enabled: true, operatingSystem: "LINUX", connectionType: "SSH_KEY", sshKeyId: "key", hostKeySha256: "pinned" });
  mocks.servers.mockResolvedValue([server("a", "Alpha"), server("b", "Beta")]);
  mocks.detail.mockResolvedValue({ command: "uptime", title: "Check", status: "FAILED", canaryFirst: true, maxConcurrency: 2, stopOnFailure: false,
    targets: [{ dispatchOrder: 0, status: "COMPLETED", server: { id: "a" } }, { dispatchOrder: 1, status: "FAILED", server: { id: "b" } }] });
  renderWithI18n(await CommandsPage({ searchParams: Promise.resolve({ fromRequestId: "original", targets: "failed" }) }), { locale: "en" });
  expect(screen.getByLabelText(/Alpha/)).not.toBeChecked();
  expect(screen.getByLabelText(/Beta/)).toBeChecked();
  expect(screen.queryByText(/previous canary is unavailable/)).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "Confirm and run now" })).toBeEnabled());
});

it("explains missing server:read before querying inventory or history", async () => {
  renderWithI18n(await CommandsPage({ searchParams: Promise.resolve({ fromRequestId: "original" }) }), { locale: "en" });
  expect(screen.getByText(/requires the server:read permission/)).toBeVisible();
  expect(mocks.servers).not.toHaveBeenCalled(); expect(mocks.detail).not.toHaveBeenCalled();
});

it.each([{ first: [] }, { first: [{ dispatchOrder: 0, server: null }] }])("does not promote the first visible server when the historical canary is gone (%j)", async ({ first }) => {
  mocks.perms.add("server:read"); mocks.perms.add("command:read");
  mocks.servers.mockResolvedValue([{ id: "b", name: "Beta", host: "b.local", enabled: true, operatingSystem: "LINUX", connectionType: "SSH_KEY", sshKeyId: "key", hostKeySha256: "pinned" }]);
  mocks.detail.mockResolvedValue({ command: "hostname", title: "Check", canaryFirst: true, maxConcurrency: 2, stopOnFailure: true, targets: [...first, { dispatchOrder: 1, server: { id: "b" } }] });
  renderWithI18n(await CommandsPage({ searchParams: Promise.resolve({ fromRequestId: "original" }) }), { locale: "en" });
  expect(screen.getByText(/previous canary is unavailable/)).toBeVisible(); expect(screen.getByLabelText("Target #1 (canary)")).toHaveValue("");
  expect(screen.getByRole("button", { name: "Request approval" })).toBeDisabled();
});
