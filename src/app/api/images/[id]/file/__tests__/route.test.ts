import { tmpdir } from "node:os";
import path from "node:path";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getApiSessionMock, imageFindUniqueMock, verifyBearerTokenMock } = vi.hoisted(() => ({
  getApiSessionMock: vi.fn(),
  imageFindUniqueMock: vi.fn(),
  verifyBearerTokenMock: vi.fn(),
}));

vi.mock("@/lib/auth/api-session", () => ({
  getApiSession: getApiSessionMock,

  isSessionPayload: (value: unknown) => Boolean(value),
}));
vi.mock("@/lib/auth/bearer-token", () => ({
  hasBearerAuthorization: (request: Request) =>
    /^Bearer\s+/i.test(request.headers.get("authorization") ?? ""),
  verifyBearerToken: verifyBearerTokenMock,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    imageUpload: { findUnique: imageFindUniqueMock },
  },
}));
vi.mock("@/lib/image-bed/constants", async () => ({
  UPLOAD_DIR: (await import("node:path")).join((await import("node:os")).tmpdir(), "vcontrolhub-image-file-test"),
}));

import { GET } from "../route";

const ownerSession = {
  userId: "u1",
  username: "owner",
  permissions: ["image:read"],
  roles: ["user"],
  mustChangePassword: false,
  currentTeamId: "team_1",
};
const imageReaderSession = {
  userId: "reader_1",
  username: "reader",
  roles: ["viewer"],
  mustChangePassword: false,
  currentTeamId: "team_1",
};
const mediaManagerSession = {
  userId: "mgr_1",
  username: "manager",
  roles: ["admin"],
  mustChangePassword: false,
  currentTeamId: "team_1",
};
const otherSession = {
  userId: "u2",
  username: "other",
  roles: ["user"],
  mustChangePassword: false,
  currentTeamId: "team_2",
};
const params = { params: Promise.resolve({ id: "img_1" }) };
const uploadRoot = path.join(tmpdir(), "vcontrolhub-image-file-test");

function image(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "img_1",
    storageKey: "2026/photo.png",
    mimeType: "image/png",
    filename: "photo.png",
    isPublic: true,
    userId: "u1",
    teamId: "team_1",
    ...overrides,
  };
}

describe("GET /api/images/[id]/file", () => {
  it("gives private and missing images the same readable browser page and retains the JSON API", async () => {
    const open = () => GET(new Request("http://local/api/images/img_1/file", { headers: { accept: "text/html" } }), params);
    imageFindUniqueMock.mockResolvedValueOnce(image({ isPublic: false })).mockResolvedValue(null);
    const denied = await open();
    const missing = await open();
    expect(denied.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(denied.headers.get("content-type")).toContain("text/html");
    const html = await denied.text();
    expect(html).toContain("<h1>");
    expect(html).not.toContain("photo.png");
    expect(await missing.text()).toBe(html);
    const api = await GET(new Request("http://local/api/images/img_1/file"), params);
    expect(await api.json()).toHaveProperty("error");
  });

  it("revokes owner reads after customer transfer or customer deletion", async () => {
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: false }));
    getApiSessionMock.mockResolvedValue({ ...ownerSession, currentTeamId: "team_2" });
    expect((await GET(new Request("http://local/api/images/img_1/file"), params)).status).toBe(404);
    getApiSessionMock.mockResolvedValue(ownerSession);
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: false, team: { deletedAt: new Date() } }));
    expect((await GET(new Request("http://local/api/images/img_1/file"), params)).status).toBe(404);
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    getApiSessionMock.mockResolvedValue(null);
    verifyBearerTokenMock.mockResolvedValue(null);
    await mkdir(`${uploadRoot}/2026`, { recursive: true });
    await writeFile(`${uploadRoot}/2026/photo.png`, Buffer.from("png"));
  });

  afterEach(async () => {
    await rm(uploadRoot, { recursive: true, force: true });
  });

  it("does not serve a deleted customer's public image", async () => {
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: true, team: { deletedAt: new Date("2026-10-01T00:00:00Z") } }));
    const response = await GET(new Request("http://local/api/images/img_1/file"), params);
    expect(response.status).toBe(404);
  });

  it("honors a wildcard validator only on an accessible image", async () => {
    const request = () => new Request("http://local/api/images/img_1/file", { headers: { "If-None-Match": "*" } });
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: true }));
    const cached = await GET(request(), params);
    expect(cached.status).toBe(304);
    expect(cached.body).toBeNull();
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: true, team: { deletedAt: new Date() } }));
    expect((await GET(request(), params)).status).toBe(404);
  });

  it("streams public images without requiring a logged-in session so copied external links work", async () => {
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: true }));

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(200);
    expect(getApiSessionMock).not.toHaveBeenCalled();
    expect(imageFindUniqueMock).toHaveBeenCalledWith({
      where: { id: "img_1" },
      select: {
        id: true,
        storageKey: true,
        checksum: true,
        createdAt: true,
        mimeType: true,
        filename: true,
        isPublic: true,
        userId: true,
        teamId: true,
        team: { select: { deletedAt: true } },
      },
    });
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Length")).toBe("3");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, no-cache, must-revalidate",
    );
  });

  it("lets the owner preview a private image from the image-bed page", async () => {
    getApiSessionMock.mockResolvedValue(ownerSession);
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: false }));

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(200);
    expect(getApiSessionMock).toHaveBeenCalled();
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("streams images with Unicode filenames using an encoded disposition", async () => {
    imageFindUniqueMock.mockResolvedValue(image({ filename: "项目截图.png" }));
    const response = await GET(new Request("http://local/api/images/img_1/file"), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain(encodeURIComponent("项目截图.png"));
    expect(await response.text()).toBe("png");
  });

  it("lets a Bearer token owner preview their private team image", async () => {
    verifyBearerTokenMock.mockResolvedValueOnce({
      userId: "u1",
      tokenId: "tok_1",
      scopes: ["image:read"],
      session: { ...ownerSession, roles: [], permissions: ["image:read"] },
    });
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: false }));

    const response = await GET(
      new Request("http://local/api/images/img_1/file", {
        headers: { authorization: "Bearer whr_token" },
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(getApiSessionMock).not.toHaveBeenCalled();
  });

  it("does not fall back to a cookie when a private-image Bearer token is invalid", async () => {
    getApiSessionMock.mockResolvedValue(ownerSession);
    imageFindUniqueMock.mockResolvedValue(image({ isPublic: false }));

    const response = await GET(
      new Request("http://local/api/images/img_1/file", {
        headers: { authorization: "Bearer revoked" },
      }),
      params,
    );

    expect(response.status).toBe(404);
    expect(getApiSessionMock).not.toHaveBeenCalled();
  });

  it("does not let bare image:read viewers preview another user's private image", async () => {
    getApiSessionMock.mockResolvedValue(imageReaderSession);
    imageFindUniqueMock.mockResolvedValue(
      image({ isPublic: false, userId: "u1" }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(404);
  });

  it("lets media/team managers preview another user's private image", async () => {
    getApiSessionMock.mockResolvedValue(mediaManagerSession);
    imageFindUniqueMock.mockResolvedValue(
      image({ isPublic: false, userId: "u1" }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(200);
  });

  it("does not let a team media manager preview another team's private image", async () => {
    getApiSessionMock.mockResolvedValue({
      ...mediaManagerSession,
      roles: ["operator"],
      currentTeamId: "team_1",
    });
    imageFindUniqueMock.mockResolvedValue(
      image({ isPublic: false, userId: "u_foreign", teamId: "team_2" }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(404);
  });

  it("does not treat legacy unassigned private images as shared with team managers", async () => {
    getApiSessionMock.mockResolvedValue({
      ...mediaManagerSession,
      roles: ["operator"],
    });
    imageFindUniqueMock.mockResolvedValue(
      image({ isPublic: false, userId: "legacy_owner", teamId: null }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );

    expect(response.status).toBe(404);
  });

  it("blocks non-public images from unrelated users", async () => {
    getApiSessionMock.mockResolvedValue(otherSession);
    imageFindUniqueMock.mockResolvedValue(
      image({ isPublic: false, userId: "u1" }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );
    expect(response.status).toBe(404);
  });

  it("rejects escaped storage keys before touching outside the upload root", async () => {
    imageFindUniqueMock.mockResolvedValue(
      image({
        storageKey: "../../etc/passwd",
        mimeType: "text/plain",
        filename: "passwd",
        isPublic: true,
      }),
    );

    const response = await GET(
      new Request("http://local/api/images/img_1/file"),
      params,
    );
    expect(response.status).toBe(400);
  });
});
