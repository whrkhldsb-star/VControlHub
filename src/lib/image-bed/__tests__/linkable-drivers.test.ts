// @vitest-environment jsdom
/**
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

import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  csrfFetch: vi.fn(),
  storageNodeFindFirst: vi.fn(),
  sessionCreate: vi.fn(),
  assertStorageAccess: vi.fn(),
  uploadDir: "",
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

import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";
import { initMediaUploadSession } from "@/lib/storage/upload-session";
import { useLinkedStorageNodes } from "@/components/storage/use-linked-storage-nodes";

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
      if (String(input).startsWith("/api/storage/nodes?operation=")) return { nodes: NODES };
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
      })).rejects.toMatchObject({ reason: "storage_upload_not_supported" });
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

  it("offers only LOCAL and SFTP nodes to upload a picture to or publish one from", async () => {
    for (const operation of ["write", "read"] as const) {
      const { result, unmount } = renderHookWithI18n(() => useLinkedStorageNodes(operation));
      await waitFor(() => expect(result.current.data?.map((node) => node.id)).toEqual(["node_local", "node_sftp"]));
      unmount();
    }
  });
});
