// @vitest-environment node
import { readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiSessionMock,
  sessionHasPermissionMock,
  authenticateBearerMock,
  imageCreateMock,
  storageFindFirstMock,
  assertStorageAccessMock,
  indexLinkedStorageImageMock,
  releaseStorageQuotaGuardMock,
  extractMetadataMock,
} = vi.hoisted(() => ({
  requireApiSessionMock: vi.fn(),
  sessionHasPermissionMock: vi.fn(),
  authenticateBearerMock: vi.fn(),
  imageCreateMock: vi.fn(),
  storageFindFirstMock: vi.fn(),
  assertStorageAccessMock: vi.fn(),
  indexLinkedStorageImageMock: vi.fn(),
  releaseStorageQuotaGuardMock: vi.fn(),
  extractMetadataMock: vi.fn(),
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: requireApiSessionMock,

  isSessionPayload: (value: unknown) => Boolean(value),
}));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: sessionHasPermissionMock,
}));
vi.mock("@/lib/auth/bearer-token", () => ({
  authenticateBearerForPermissions: authenticateBearerMock,
  hasBearerAuthorization: (request: Request) =>
    /^Bearer\s+/i.test(request.headers.get("authorization") ?? ""),
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: assertStorageAccessMock,
  lockStorageWriteAccess: assertStorageAccessMock,
  releaseStorageQuotaGuard: releaseStorageQuotaGuardMock,
}));
vi.mock("@/lib/image-bed/linked-storage", () => ({
  indexLinkedStorageImage: indexLinkedStorageImageMock,
}));
vi.mock("@/lib/storage/file-overwrite-lock", () => ({ lockStorageFileOverwrite: async () => async () => {} }));
vi.mock("@/lib/db", () => ({
  prisma: {
    fileEntry: { findFirst: vi.fn() },
    imageUpload: { create: imageCreateMock },
    storageNode: { findFirst: storageFindFirstMock },
  },
}));
vi.mock("@/lib/image-bed/constants", () => ({
  UPLOAD_DIR: "/tmp/vcontrolhub-image-upload-test",
}));
vi.mock("@/lib/image/service", () => ({
  extractMetadata: extractMetadataMock,
  generateThumbnail: vi.fn().mockResolvedValue(Buffer.from("thumb")),
  convertToWebP: vi.fn().mockResolvedValue(Buffer.from("webp")),
  convertToAVIF: vi.fn().mockResolvedValue(Buffer.from("avif")),
  canonicalImageMime: (format?: string) =>
    format ? (format === "svg" ? "image/svg+xml" : `image/${format}`) : "application/octet-stream",
  MAX_IMAGE_PIXELS: 50_000_000,
}));

import { POST } from "../route";

const uploadRoot = "/tmp/vcontrolhub-image-upload-test";
const session = { userId: "u1", username: "admin", roles: ["admin"], currentTeamId: "team_a" };
let requestSequence = 0;

function uploadRequest(
  extra?: Record<string, string>,
  headers?: Record<string, string>,
  filename = "photo.png",
) {
  const formData = new FormData();
  formData.set(
    "file",
    new Blob([Buffer.from("png")], { type: "image/png" }),
    filename,
  );
  for (const [key, value] of Object.entries(extra ?? {})) {
    formData.set(key, value);
  }
  return new Request("http://local/api/images/upload", {
    method: "POST",
    body: formData,
    headers: {
      "x-forwarded-for": `192.0.2.${++requestSequence}`,
      // Real browser multipart uploads always declare a length; the route
      // rejects a missing Content-Length with 411 before parsing the body.
      "content-length": "1024",
      ...headers,
    },
  });
}

async function listFiles(root: string) {
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}

describe("POST /api/images/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValue(session);
    sessionHasPermissionMock.mockReturnValue(true);
    authenticateBearerMock.mockResolvedValue(null);
    imageCreateMock.mockResolvedValue({ id: "img_1", filename: "photo.png" });
    assertStorageAccessMock.mockResolvedValue({ allowed: true });
    indexLinkedStorageImageMock.mockResolvedValue(undefined);
    releaseStorageQuotaGuardMock.mockResolvedValue(undefined);
    extractMetadataMock.mockResolvedValue({ width: 2, height: 2, format: "png", sizeBytes: 3 });
  });

  afterEach(async () => {
    await rm(uploadRoot, { recursive: true, force: true });
  });

  it("keeps session upload permission and creates image records", async () => {
    const response = await POST(uploadRequest());
    expect(response.status).toBe(201);
    expect(requireApiSessionMock).toHaveBeenCalled();
    expect(sessionHasPermissionMock).toHaveBeenCalledWith(
      session,
      "storage:write",
    );
    expect(imageCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: "u1", mimeType: "image/png" }),
      }),
    );
  });

  it("keeps Bearer token image:write uploads without a session", async () => {
    authenticateBearerMock.mockResolvedValueOnce({
      userId: "api_user",
      tokenId: "tok_1",
      scopes: ["image:write"],
      session: {
        ...session,
        userId: "api_user",
        currentTeamId: "team_token",
        roles: [],
        permissions: ["image:write"],
      },
    });

    const response = await POST(uploadRequest(undefined, { authorization: "Bearer upload-token" }));
    expect(response.status).toBe(201);
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(sessionHasPermissionMock).not.toHaveBeenCalledWith(expect.anything(), "storage:write");
    expect(imageCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "api_user",
          teamId: "team_token",
        }),
      }),
    );
  });

  it("does not fall back to a cookie session when an explicit Bearer token is invalid", async () => {
    const response = await POST(
      uploadRequest(undefined, { authorization: "Bearer revoked-token" }),
    );

    expect(response.status).toBe(401);
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(imageCreateMock).not.toHaveBeenCalled();
  });

  it("returns a JSON validation error and request ID for invalid Bearer upload bytes", async () => {
    const token = { userId: session.userId, session, scopes: ["image:write"] };
    authenticateBearerMock.mockResolvedValueOnce(token);
    extractMetadataMock.mockRejectedValueOnce(new Error("decoder internal details"));

    const response = await POST(uploadRequest(undefined, { authorization: "Bearer upload-token" }));

    expect(response.status).toBe(400);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).not.toContain("decoder internal details");
    expect(imageCreateMock).not.toHaveBeenCalled();
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it("returns a sanitized JSON error and removes files after a Bearer database failure", async () => {
    const token = { userId: session.userId, session, scopes: ["image:write"] };
    authenticateBearerMock.mockResolvedValueOnce(token);
    imageCreateMock.mockRejectedValueOnce(new Error("private database connection details"));

    const response = await POST(uploadRequest(undefined, { authorization: "Bearer upload-token" }));

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(await response.text()).not.toContain("private database connection details");
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it("rejects session callers without storage write permission", async () => {
    sessionHasPermissionMock.mockImplementation((_session, permission) => permission !== "storage:write");

    const response = await POST(uploadRequest());
    expect(response.status).toBe(403);
  });

  it("preserves insufficient Token scope responses without cookie fallback", async () => {
    authenticateBearerMock.mockResolvedValueOnce(Response.json({ error: "Insufficient scope" }, { status: 403 }));

    const response = await POST(uploadRequest(undefined, { authorization: "Bearer read-only-token" }));

    expect(response.status).toBe(403);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(imageCreateMock).not.toHaveBeenCalled();
  });

  it("contains Token authentication failures within the JSON error boundary", async () => {
    authenticateBearerMock.mockRejectedValueOnce(new Error("private token lookup failure"));

    const response = await POST(uploadRequest(undefined, { authorization: "Bearer upload-token" }));

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(await response.text()).not.toContain("private token lookup failure");
    expect(requireApiSessionMock).not.toHaveBeenCalled();
    expect(imageCreateMock).not.toHaveBeenCalled();
  });

  it("rejects MIME-spoofed bytes that cannot be decoded as an image", async () => {
    extractMetadataMock.mockRejectedValueOnce(new Error("unsupported image format"));

    const response = await POST(uploadRequest());

    expect(response.status).toBe(400);
    expect(imageCreateMock).not.toHaveBeenCalled();
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it("rejects a decompression bomb whose decoded dimensions exceed the pixel cap", async () => {
    // A small file can still declare gigapixel dimensions. Reject before we
    // run the variant encoders three more times.
    extractMetadataMock.mockResolvedValueOnce({
      width: 60000,
      height: 60000,
      format: "png",
      sizeBytes: 3,
    });

    const response = await POST(uploadRequest());

    expect(response.status).toBe(400);
    expect(imageCreateMock).not.toHaveBeenCalled();
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it("persists the sharp-detected MIME, not the client-declared Content-Type", async () => {
    // Client Blob claims image/png (see uploadRequest), but sharp sniffs webp.
    // The stored record must reflect the real bytes so a spoofed header can
    // never dictate how the file is later served.
    extractMetadataMock.mockResolvedValueOnce({
      width: 2,
      height: 2,
      format: "webp",
      sizeBytes: 3,
    });

    const response = await POST(uploadRequest());

    expect(response.status).toBe(201);
    expect(imageCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ mimeType: "image/webp" }),
      }),
    );
  });

  it("stores the original and a thumbnail only: no WebP/AVIF copies encoded inside the web process", async () => {
    // Nothing served those copies, and decoding a 24 MP photo three times at once with a minute-long AVIF encode
    // could get the whole web process killed by its memory limit.
    const service = await import("@/lib/image/service");
    const response = await POST(uploadRequest());

    expect(response.status).toBe(201);
    const files = await listFiles(uploadRoot);
    expect(files).toHaveLength(2);
    expect(files.some((file) => file.endsWith("_thumb.webp"))).toBe(true);
    expect(files.some((file) => file.endsWith(".avif"))).toBe(false);
    expect(service.convertToAVIF).not.toHaveBeenCalled();
    expect(service.convertToWebP).not.toHaveBeenCalled();
  });

  it.each(["photo.webp", "photo.avif"])("preserves original bytes when a PNG is named %s", async (filename) => {
    const response = await POST(uploadRequest(undefined, undefined, filename));

    expect(response.status).toBe(201);
    const { storageKey, checksum } = imageCreateMock.mock.calls[0]![0].data;
    const original = await readFile(`${uploadRoot}/${storageKey}`);
    expect(original).toEqual(Buffer.from("png"));
    expect(createHash("sha256").update(original).digest("hex")).toBe(checksum);
    expect(imageCreateMock).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ filename, mimeType: "image/png" }),
    }));
  });

  it("removes written image-bed files when image record creation fails", async () => {
    imageCreateMock.mockRejectedValueOnce(new Error("database unavailable"));

    const response = await POST(uploadRequest());

    expect(response.status).toBe(500);
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it.each(["denied", "throws"])("removes image files when linked storage authorization %s", async (failure) => {
    if (failure === "denied") assertStorageAccessMock.mockResolvedValueOnce({ allowed: false });
    else assertStorageAccessMock.mockRejectedValueOnce(new Error("storage lookup failed"));

    const response = await POST(uploadRequest({ storageNodeId: "node_1", relativePath: "gallery" }));

    expect(response.status).toBe(failure === "denied" ? 403 : 500);
    expect(imageCreateMock).not.toHaveBeenCalled();
    expect(storageFindFirstMock).not.toHaveBeenCalled();
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it.each([["", ""], ["gallery\\set", "gallery/set/"]])("indexes the same normalized path it authorizes and writes for directory %s", async (directory, prefix) => {
    const localRoot = "/tmp/vcontrolhub-image-canonical-test";
    storageFindFirstMock.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: localRoot });
    try {
      const response = await POST(uploadRequest({ storageNodeId: "node_1", relativePath: directory }));
      expect(response.status).toBe(201);
      const { data } = imageCreateMock.mock.calls[0]![0];
      expect(data.relativePath).toBe(prefix + data.storageKey);
      expect(assertStorageAccessMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: data.relativePath }));
      expect(indexLinkedStorageImageMock).toHaveBeenCalledWith(expect.objectContaining({ relativePath: data.relativePath }));
      expect(await listFiles(localRoot + "/" + prefix)).toContain(data.storageKey);
    } finally { await rm(localRoot, { recursive: true, force: true }); }
  });

  it("rejects a linked image below a recycled ancestor and rolls back standalone bytes", async () => {
    const { prisma } = await import("@/lib/db");
    vi.mocked(prisma.fileEntry.findFirst).mockResolvedValueOnce({ id: "recycled-gallery" } as never);
    storageFindFirstMock.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: uploadRoot });
    const response = await POST(uploadRequest({ storageNodeId: "node_1", relativePath: "gallery/sub" }));
    expect(response.status).toBe(409);
    expect(indexLinkedStorageImageMock).not.toHaveBeenCalled();
    expect(imageCreateMock).not.toHaveBeenCalled();
    expect(await listFiles(uploadRoot)).toEqual([]);
  });

  it("holds the linked storage quota guard until file indexing commits", async () => {
    const localRoot = "/tmp/vcontrolhub-image-upload-quota-test";
    const access = { allowed: true, releaseQuotaGuard: vi.fn() };
    assertStorageAccessMock.mockResolvedValueOnce(access);
    storageFindFirstMock.mockResolvedValueOnce({ id: "node_1", driver: "LOCAL", basePath: localRoot });
    let finishIndexing!: () => void;
    indexLinkedStorageImageMock.mockReturnValueOnce(new Promise<void>((resolve) => { finishIndexing = resolve; }));
    const pending = POST(uploadRequest({ storageNodeId: "node_1", relativePath: "gallery" }));
    try {
      await vi.waitFor(() => expect(indexLinkedStorageImageMock).toHaveBeenCalled());
      expect(releaseStorageQuotaGuardMock).not.toHaveBeenCalled();
      finishIndexing();
      expect((await pending).status).toBe(201);
      expect(releaseStorageQuotaGuardMock).toHaveBeenCalledExactlyOnceWith(access);
    } finally {
      finishIndexing();
      await pending;
      await rm(localRoot, { recursive: true, force: true });
    }
  });

  it("removes image-bed and LOCAL storage copies when linked image record creation fails", async () => {
    const localRoot = "/tmp/vcontrolhub-image-upload-storage-copy-test";
    await rm(localRoot, { recursive: true, force: true });
    storageFindFirstMock.mockResolvedValueOnce({
      id: "node_1",
      driver: "LOCAL",
      basePath: localRoot,
    });
    imageCreateMock.mockRejectedValueOnce(new Error("database unavailable"));

    const response = await POST(
      uploadRequest({ storageNodeId: "node_1", relativePath: "gallery" }),
    );

    expect(response.status).toBe(500);
    expect(await listFiles(uploadRoot)).toEqual([]);
    expect(await listFiles(`${localRoot}/gallery`)).toEqual([]);
    await rm(localRoot, { recursive: true, force: true });
  });
});
