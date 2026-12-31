import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/i18n/translations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n/translations")>()),
  getServerLocale: async () => "en",
}));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: vi.fn(async () => ({ userId: "u1", roles: ["admin"], currentTeamId: "t1" })) }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: vi.fn(() => false) }));
vi.mock("@/lib/share-link/service", () => ({
  SHARE_LINK_STATUS_FILTERS: ["active", "expired", "revoked"],
  listShareLinkPage: vi.fn(async () => ({ shares: [], total: 0, page: 1, pageSize: 20 })),
}));
vi.mock("@/lib/storage", () => ({
  listStorageNodes: vi.fn(async () => []),
  getStorageAccessCapabilities: vi.fn(),
  getStorageAccessCapabilityKey: ({ storageNodeId }: { storageNodeId: string }) => storageNodeId,
}));
vi.mock("../quick-share", () => ({ QuickShare: ({ nodes }: { nodes: { name: string }[] }) => <div>Upload to {nodes.map(node => node.name).join(", ")}</div> }));
vi.mock("../create-share-form", () => ({ CreateShareForm: () => null }));
vi.mock("../share-access-report", () => ({ ShareAccessReport: () => null }));
vi.mock("../share-file-picker", () => ({ ShareFilePicker: () => null }));
vi.mock("../share-purge-button", () => ({ SharePurgeButton: () => null }));
vi.mock("@/components/page-header-icon", () => ({ PageHeaderIcon: () => null }));

import SharesPage from "../page";
import { listShareLinkPage } from "@/lib/share-link/service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getStorageAccessCapabilities, listStorageNodes } from "@/lib/storage";

vi.mock("../share-access-logs", () => ({ ShareAccessLogsButton: () => null }));

it("checks the exact submission receipt even if its records have not appeared yet", async () => {
  const requestId = "38937580-0071-4d26-8b12-b36948c86c67";
  render(await SharesPage({ searchParams: Promise.resolve({ requestId }) }));
  expect(listShareLinkPage).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "u1" }), expect.objectContaining({ requestId }));
  expect(screen.getByText(/No shares found for this request yet/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Clear filters" })).toHaveAttribute("href", "/shares");
});

it("only offers quick share on nodes where the upload folder is readable and writable", async () => {
  const nodes = [
    { id: "both", name: "Drive", teamName: "Customer" },
    { id: "read", name: "Read only" },
    { id: "write", name: "Write only" },
    { id: "agent", name: "Read-only agent", fileAgent: { writable: false } },
  ];
  vi.mocked(listStorageNodes).mockResolvedValueOnce(nodes.map(node => ({ ...node, driver: "LOCAL" })) as never);
  vi.mocked(getStorageAccessCapabilities).mockResolvedValueOnce(new Map(nodes.map(({ id }) => [
    id, { canRead: id !== "write", canWrite: id !== "read", canDelete: false },
  ])));
  vi.mocked(sessionHasPermission).mockImplementation((_session, permission) => ["share:create", "storage:read", "storage:write"].includes(permission));
  try {
    render(await SharesPage({}));
    expect(getStorageAccessCapabilities).toHaveBeenCalledWith(expect.objectContaining({
      targets: nodes.map(node => ({ storageNodeId: node.id, relativePath: "QuickShare" })),
    }));
    expect(screen.getByText("Upload to Customer · Drive")).toBeVisible();
  } finally {
    vi.mocked(sessionHasPermission).mockImplementation(() => false);
  }
});

it.each([
  { revokedAt: new Date(), expiresAt: null, status: "Revoked" },
  { revokedAt: null, expiresAt: new Date(0), status: "Expired" },
  { revokedAt: null, expiresAt: null, status: "Download limit reached" },
])("only shows the $status badge on an unavailable download", async ({ revokedAt, expiresAt, status }) => {
  vi.mocked(listShareLinkPage).mockResolvedValueOnce({
    shares: [{
      id: "one", name: "one.pdf", path: "one.pdf", storageNode: { name: "Archive" }, createdAt: new Date(),
      permissionLevel: "download", maxDownloads: 1, accessCount: 1, revokedAt, expiresAt,
    }],
    total: 1, page: 1, pageSize: 20,
  } as never);
  render(await SharesPage({}));
  const row = screen.getByRole("heading", { name: "one.pdf" }).parentElement!.parentElement!;
  expect(row).toHaveTextContent(status);
  expect(row).not.toHaveTextContent(/\bDownload\b(?! limit)|\bActive\b/);
});

/**
 * A search with no result replaced the whole list body with the empty state,
 * search box and status filter included: they could only be changed by going
 * back or editing the address.
 */
describe("shares page with a parameter given twice", () => {
  it("opens with the first value instead of the error screen", async () => {
    // The router hands ?q=a&q=b over as a list, and the page called .trim() on it.
    const twice = { q: ["first", "second"], status: ["revoked", "active"] } as unknown as { q: string };
    render(await SharesPage({ searchParams: Promise.resolve(twice) }));
    expect(screen.getByRole("searchbox")).toHaveValue("first");
    expect(screen.getByRole("combobox")).toHaveValue("revoked");
  });
});

describe("shares page with no matching shares", () => {
  it("keeps the search and status filter next to the empty state", async () => {
    render(await SharesPage({ searchParams: Promise.resolve({ q: "nothing-matches", status: "revoked" }) }));
    expect(screen.getByRole("searchbox")).toHaveValue("nothing-matches");
    expect(screen.getByRole("combobox")).toHaveValue("revoked");
  });
});

describe("[U5-16] the shares page says what this account can do with share links", () => {
  it("tells a reader which records it can look up and when they appear, without offering to revoke or create", async () => {
    render(await SharesPage({}));
    expect(screen.getByText("Look up this customer's share links: path, expiry, downloads and each link's access log.")).toBeInTheDocument();
    expect(screen.getByText(/When a colleague who may share files creates one, its expiry, downloads and access log can be looked up here/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Review and revoke|pick files below/);
  });

  it("names revoking and creating to an account that may do both", async () => {
    vi.mocked(sessionHasPermission).mockImplementation((_session, permission) => ["share:manage", "share:create", "storage:read"].includes(permission));
    try {
      render(await SharesPage({}));
      expect(screen.getByText(/Review and revoke existing share links, or pick files below to share them/)).toBeInTheDocument();
      expect(screen.getByText("No share links yet. Create your first link below.")).toBeInTheDocument();
    } finally {
      vi.mocked(sessionHasPermission).mockImplementation(() => false);
    }
  });
});
