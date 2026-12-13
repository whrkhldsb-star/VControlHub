/**
 * Shard 2b (storage / files / WebDAV / uploads / media / shares) regression tests.
 *
 * Image-bed images keep their linked storage copy on LOCAL/SFTP nodes only:
 * `/api/images/upload`, the chunked `/api/images/upload/[id]/complete` and
 * `/api/images/publish-from-storage` refuse every other driver, and
 * removeOwnedLinkedCopies cleans up only those. The node pickers nevertheless
 * offered every writable node (`/api/storage/nodes?operation=write` also lists
 * WebDAV and File Agent nodes) and the media upload panel pre-selected the
 * first one, so every upload to such a node failed — a chunked one only after
 * all of its chunks had been sent, since the init route accepted the node.
 */
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  storageNodeFindFirst: vi.fn(),
  sessionCreate: vi.fn(),
  assertStorageAccess: vi.fn(),
  uploadDir: "",
}));

vi.mock("@/lib/auth/csrf-client", () => ({
  csrfFetch: mocks.csrfFetch,
}));
vi.mock("@/lib/http/csrf-token", () => ({ getCsrfTokenFromCookie: vi.fn(() => "csrf-test-token") }));

vi.mock("@/lib/http/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/http/api-client")>()),
  api: {
    get: mocks.csrfFetch,
    post: mocks.csrfFetch,
    patch: mocks.csrfFetch,
    put: mocks.csrfFetch,
    delete: mocks.csrfFetch,
  },
  apiRequest: mocks.csrfFetch,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/media",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findFirst: mocks.storageNodeFindFirst },
    mediaUploadSession: { create: mocks.sessionCreate },
  },
}));

vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: mocks.assertStorageAccess,
}));

vi.mock("@/lib/storage/upload-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/upload-limits")>()),
  readStorageUploadMaxBytes: vi.fn(async () => 1024 * 1024 * 1024),
  freeBytesOn: vi.fn(async () => null),
}));

vi.mock("@/lib/runtime/work-dirs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runtime/work-dirs")>()),
  uploadTmpDir: () => mocks.uploadDir,
}));

import { renderHookWithI18n, renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { initMediaUploadSession } from "@/lib/storage/upload-session";
import { MediaImageUploadPanel } from "@/app/media/media-image-upload-panel";
import { useImageBedActions } from "@/app/image-bed/use-image-bed-actions";

const session = { userId: "u_1", username: "member", roles: ["operator"], currentTeamId: "team_1" } as never;

const NODES = [
  { id: "node_webdav", name: "Cloud drive", driver: "WEBDAV" },
  { id: "node_agent", name: "Office share", driver: "AGENT" },
  { id: "node_local", name: "Local disk", driver: "LOCAL" },
  { id: "node_sftp", name: "Remote disk", driver: "SFTP" },
];

describe("image-bed storage linking only offers and admits LOCAL/SFTP nodes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.uploadDir = mkdtempSync(path.join(os.tmpdir(), "vch-shard-2b-"));
    mocks.assertStorageAccess.mockResolvedValue({ allowed: true });
    mocks.sessionCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "sess_1",
      resultImageId: null,
      checksum: null,
      errorMessage: null,
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    }));
    mocks.csrfFetch.mockImplementation(async (input: unknown) => {
      if (String(input) === "/api/storage/nodes?operation=write") return { nodes: NODES };
      return {};
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("classifies only LOCAL and SFTP as linkable", () => {
    expect(NODES.filter((node) => supportsLinkedStorageCopy(node.driver)).map((node) => node.id))
      .toEqual(["node_local", "node_sftp"]);
    expect(supportsLinkedStorageCopy(undefined)).toBe(false);
  });

  it("refuses a chunked image session for a WebDAV or File Agent node before any chunk is sent", async () => {
    for (const driver of ["WEBDAV", "AGENT"]) {
      mocks.storageNodeFindFirst.mockResolvedValueOnce({ id: `node_${driver}`, teamId: "team_1", driver });
      await expect(initMediaUploadSession({
        imageDestination: true,
        userId: "u_1",
        filename: "photo.png",
        mimeType: "image/png",
        totalSize: 4096,
        storageNodeId: `node_${driver}`,
        relativePath: "image-bed",
        session,
      })).rejects.toMatchObject({ code: "storage_upload_not_supported" });
    }
    expect(mocks.sessionCreate).not.toHaveBeenCalled();
  });

  it("still opens a chunked image session for a LOCAL node", async () => {
    mocks.storageNodeFindFirst.mockResolvedValueOnce({ id: "node_local", teamId: "team_1", driver: "LOCAL" });
    const view = await initMediaUploadSession({
      imageDestination: true,
      userId: "u_1",
      filename: "photo.png",
      mimeType: "image/png",
      totalSize: 4096,
      storageNodeId: "node_local",
      relativePath: "image-bed",
      session,
    });
    expect(view.storageNodeId).toBe("node_local");
    expect(mocks.sessionCreate).toHaveBeenCalledTimes(1);
  });

  it("the media upload panel neither lists nor pre-selects a node an image upload would be refused on", async () => {
    renderWithI18n(createElement(MediaImageUploadPanel));
    fireEvent.click(screen.getByRole("button", { name: "加载存储节点" }));
    await waitFor(() => expect(screen.getByRole("option", { name: /Local disk/ })).toBeInTheDocument());
    const select = screen.getByLabelText("存储节点") as HTMLSelectElement;
    const offered = Array.from(select.options).map((option) => option.value).filter(Boolean);
    expect(offered).toEqual(["node_local", "node_sftp"]);
    // The first node of the list was pre-selected: it used to be the WebDAV one.
    expect(select.value).toBe("node_local");
  });

  it("the image bed publish/upload picker lists LOCAL and SFTP nodes only", async () => {
    const { result } = renderHookWithI18n(() => useImageBedActions({
      t: (key: string) => key,
      search: "",
      page: 1,
      showAll: false,
      images: [],
      fetchImages: () => {},
    } as never));
    await act(async () => { await result.current.fetchStorageNodes(false); });
    expect(result.current.storageNodes.map((node: { id: string }) => node.id)).toEqual(["node_local", "node_sftp"]);
  });
});
