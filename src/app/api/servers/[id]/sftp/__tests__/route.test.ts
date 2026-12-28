import { File as NodeFile } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    verifyApiToken: vi.fn(),
    loadApiTokenOwnerSession: vi.fn(),
    listDirectory: vi.fn(),
    makeDirectory: vi.fn(),
    renameEntry: vi.fn(),
    deleteFile: vi.fn(),
    downloadFile: vi.fn(),
    uploadFile: vi.fn(),
    assertSftpPathAccess: vi.fn(),
    auditUserAction: vi.fn(),
    loadEnabledServerForSftp: vi.fn(async () => ({ rootPath: "/home/deploy", ssh: { host: "vps" } })),
    serverFindUnique: vi.fn(
      async (): Promise<{ id: string; teamId: string | null }> => ({ id: "srv1", teamId: null }),
    ),
    userServerAccessFindUnique: vi.fn(async () => null),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: mocks.requireApiPermission,
}));

vi.mock("@/lib/auth/api-token-verification", async original => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession }));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => vi.fn()),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    server: { findUnique: mocks.serverFindUnique },
    userServerAccess: { findUnique: mocks.userServerAccessFindUnique },
  },
}));

// The real path guard opens an SSH connection to canonicalise each path, and the
// real audit writer hits tables this harness does not stub.
vi.mock("@/lib/ssh/sftp-access-control", () => ({
  assertSftpPathAccess: mocks.assertSftpPathAccess,
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));

vi.mock("@/lib/ssh/sftp-service", () => ({
  listDirectory: mocks.listDirectory,
  makeDirectory: mocks.makeDirectory,
  renameEntry: mocks.renameEntry,
  deleteFile: mocks.deleteFile,
  downloadFile: mocks.downloadFile,
  uploadFile: mocks.uploadFile,
  sanitizeRemotePath: (p: string) => p,
  sanitizeFileName: (n: string) => n,
}));

vi.mock("@/lib/ssh/server-target", () => ({
  loadEnabledServerForSftp: mocks.loadEnabledServerForSftp,
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const listRoute = await import("../list/route");
const mkdirRoute = await import("../mkdir/route");
const renameRoute = await import("../rename/route");
const deleteRoute = await import("../delete/route");
const downloadRoute = await import("../download/route");
const uploadRoute = await import("../upload/route");

const session = { userId: "u1", username: "alice", roles: ["admin"] };

function jsonRequest(method: string, body: unknown, url = "http://local/api/servers/srv1/sftp/list") {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function params(id = "srv1") {
  return Promise.resolve({ id });
}

describe("/api/servers/[id]/sftp/list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
  });

  it("returns directory entries for a valid path", async () => {
    mocks.listDirectory.mockResolvedValue({ truncated: true, entries: [
      { name: "foo", isDirectory: true, isFile: false, isSymlink: false, size: 0, modifyTime: 1700000000, accessTime: 1700000000, owner: 0, group: 0, longname: "drwxr-xr-x foo" },
      { name: "bar.txt", isDirectory: false, isFile: true, isSymlink: false, size: 1024, modifyTime: 1700000001, accessTime: 1700000001, owner: 0, group: 0, longname: "-rw-r--r-- bar.txt" },
    ] });

    const res = await listRoute.POST(jsonRequest("POST", { path: "/root" }), { params: params() });
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.path).toBe("/root");
    expect(json.truncated).toBe(true);
    expect(json.entries).toHaveLength(2);
    expect(json.entries[0].name).toBe("foo");
    expect(json.entries[1].name).toBe("bar.txt");
  });

  it("lists the account's start directory when no path is given", async () => {
    mocks.listDirectory.mockResolvedValue({ entries: [], truncated: false });
    const res = await listRoute.POST(jsonRequest("POST", {}), { params: params() });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ path: "/home/deploy" });
    expect(mocks.assertSftpPathAccess).toHaveBeenCalledWith(expect.objectContaining({ paths: ["/home/deploy"] }));
    expect(mocks.listDirectory).toHaveBeenCalledWith("srv1", "/home/deploy", expect.objectContaining({ signal: expect.anything() }));
  });

  it("returns 400 for an empty path", async () => {
    const res = await listRoute.POST(jsonRequest("POST", { path: "" }), { params: params() });
    expect(res.status).toBe(400);
    expect(mocks.listDirectory).not.toHaveBeenCalled();
  });

  it("returns 500 when sftp service throws", async () => {
    mocks.listDirectory.mockRejectedValue(new Error("SSH connection failed"));
    const res = await listRoute.POST(jsonRequest("POST", { path: "/root" }), { params: params() });
    expect(res.status).toBe(500);
  });
});

describe("/api/servers/[id]/sftp/mkdir", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
  });

  it("creates a directory successfully", async () => {
    mocks.makeDirectory.mockResolvedValue(undefined);
    const res = await mkdirRoute.POST(
      jsonRequest("POST", { path: "/root/newdir" }, "http://local/api/servers/srv1/sftp/mkdir"),
      { params: params() },
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.path).toBe("/root/newdir");
  });

  it("returns 400 for missing path", async () => {
    const res = await mkdirRoute.POST(
      jsonRequest("POST", {}, "http://local/api/servers/srv1/sftp/mkdir"),
      { params: params() },
    );
    expect(res.status).toBe(400);
  });
});

describe("/api/servers/[id]/sftp/rename", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
  });

  it("renames successfully", async () => {
    mocks.renameEntry.mockResolvedValue(undefined);
    const res = await renameRoute.POST(
      jsonRequest("POST", { oldPath: "/root/a.txt", newPath: "/root/b.txt" }, "http://local/api/servers/srv1/sftp/rename"),
      { params: params() },
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.oldPath).toBe("/root/a.txt");
    expect(json.newPath).toBe("/root/b.txt");
  });

  it("returns 400 for missing fields", async () => {
    const res = await renameRoute.POST(
      jsonRequest("POST", { oldPath: "/root/a.txt" }, "http://local/api/servers/srv1/sftp/rename"),
      { params: params() },
    );
    expect(res.status).toBe(400);
  });
});

describe("/api/servers/[id]/sftp/delete", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
  });

  it("deletes a file successfully", async () => {
    mocks.deleteFile.mockResolvedValue(undefined);
    const res = await deleteRoute.DELETE(
      new Request("http://local/api/servers/srv1/sftp/delete?path=/root/old.txt", { method: "DELETE" }),
      { params: params() },
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.path).toBe("/root/old.txt");
  });
});

describe("/api/servers/[id]/sftp/download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session });
  });

  it("streams a file with correct headers", async () => {
    const { Readable } = await import("node:stream");
    const mockStream = Readable.from(Buffer.from("test file content"));
    mocks.downloadFile.mockResolvedValue({ stream: mockStream, size: 17 });

    const res = await downloadRoute.GET(
      new Request("http://local/api/servers/srv1/sftp/download?path=/root/file.txt", { method: "GET" }),
      { params: params() },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toContain("file.txt");
    expect(res.headers.get("Content-Length")).toBe("17");
  });
});

/**
 * Upload is the only SFTP route that parses multipart itself, so it re-implements
 * the guard chain (rate limit → permission → team scope → size checks) by hand
 * instead of inheriting it from `withApiRoute`. These tests pin that chain, and
 * in particular that a path-ACL rejection keeps its own 403/404 status instead of
 * collapsing into a 500 the way a bare `catch` would.
 */
const UPLOAD_URL = "http://local/api/servers/srv1/sftp/upload";
const BOUNDARY = "----vchUploadBoundary";
const CSRF_TOKEN = "5f".repeat(32);

// The route validates the multipart entry with `file instanceof File` against the
// global. Under this suite's jsdom environment that global is jsdom's File, which
// has no `.stream()`, while `request.formData()` hands back undici's File — a
// mismatch that cannot happen in the Next.js runtime, where both come from
// undici. Point the global at the parser's own class so the check means the same
// thing here as it does in production.
globalThis.File = NodeFile as unknown as typeof globalThis.File;

/**
 * Build the multipart body by hand. `new Response(formData)` never resolves
 * under jsdom, and `new Request(url, { body: formData })` omits Content-Length,
 * which this route rejects with 411 on purpose.
 */
function multipartRequest(
  fields: { file?: { name: string; content: string }; path?: string },
  overrides: { contentLength?: string | null; csrf?: { cookie?: string; header?: string } } = {},
) {
  const parts: string[] = [];
  if (fields.file) {
    parts.push(
      `--${BOUNDARY}`,
      `Content-Disposition: form-data; name="file"; filename="${fields.file.name}"`,
      "Content-Type: application/octet-stream",
      "",
      fields.file.content,
    );
  }
  if (fields.path !== undefined) {
    parts.push(
      `--${BOUNDARY}`,
      'Content-Disposition: form-data; name="path"',
      "",
      fields.path,
    );
  }
  parts.push(`--${BOUNDARY}--`, "");
  const body = Buffer.from(parts.join("\r\n"));

  const headers = new Headers({
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
  });
  const declared =
    overrides.contentLength === undefined
      ? String(body.byteLength)
      : overrides.contentLength;
  if (declared !== null) headers.set("content-length", declared);
  // The proxy does not run on this route, so it compares the CSRF cookie and
  // header itself; a browser upload carries both.
  const csrf = overrides.csrf ?? { cookie: CSRF_TOKEN, header: CSRF_TOKEN };
  if (csrf.cookie !== undefined) headers.set("cookie", `vcontrolhub_session=a.b; csrf_token=${csrf.cookie}`);
  if (csrf.header !== undefined) headers.set("x-csrf-token", csrf.header);

  return new Request(UPLOAD_URL, { method: "POST", headers, body });
}

describe("/api/servers/[id]/sftp/upload", () => {
  const operator = {
    userId: "u1",
    username: "alice",
    roles: ["operator"],
    currentTeamId: "team_1",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks only drops recorded calls; a mockResolvedValue/mockRejectedValue
    // set inside a test is an *implementation* and survives it. Reset the two stubs
    // whose per-test values would otherwise leak (a foreign-team server, a rejecting
    // path guard) — mockReset restores the implementation given to vi.fn().
    mocks.serverFindUnique.mockReset();
    mocks.assertSftpPathAccess.mockReset();
    mocks.requireApiPermission.mockResolvedValue({ session: operator });
    mocks.serverFindUnique.mockResolvedValue({ id: "srv1", teamId: "team_1" });
    mocks.uploadFile.mockResolvedValue(7);
  });

  it("accepts a verified, scoped upload without a cookie or CSRF header and keeps the path restriction", async () => {
    mocks.verifyApiToken.mockResolvedValueOnce({ userId: "u1", teamId: "team_1", tokenId: "token", scopes: ["server:ssh"] });
    mocks.loadApiTokenOwnerSession.mockResolvedValueOnce({ ...operator, roles: ["admin"] });
    const request = multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/home/deploy" }, { csrf: {} });
    request.headers.set("authorization", "Bearer whr_upload");

    const response = await uploadRoute.POST(request, { params: params() });

    expect(response.status).toBe(200);
    expect(mocks.requireApiPermission).not.toHaveBeenCalled();
    expect(mocks.assertSftpPathAccess).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ roles: [], permissions: ["server:ssh"], currentTeamId: "team_1" }),
      paths: ["/home/deploy/a.txt"], mutation: true,
    }));
    expect(mocks.uploadFile).toHaveBeenCalledOnce();
  });

  it("uploads the file and audits it under the caller's team", async () => {
    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json).toEqual({ success: true, path: "/root/a.txt", size: 7 });
    expect(mocks.loadEnabledServerForSftp).toHaveBeenCalledWith("srv1", "team_1", { id: "srv1", teamId: "team_1" }, expect.anything());
    expect(mocks.uploadFile).toHaveBeenCalledWith("srv1", "/root/a.txt", expect.anything(), { host: "vps", signal: expect.anything() }, undefined);
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u1",
      "sftp.upload",
      { serverId: "srv1", path: "/root/a.txt", size: 7 },
      undefined,
      "team_1",
    );
  });

  it.each([
    ["no CSRF cookie or header", {}],
    ["a CSRF cookie without the header", { cookie: CSRF_TOKEN }],
    ["a CSRF header without the cookie", { header: CSRF_TOKEN }],
    ["a header that differs from the cookie", { cookie: CSRF_TOKEN, header: "6a".repeat(32) }],
  ])("refuses an upload with %s, since the proxy's CSRF check does not run here", async (_case, csrf) => {
    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }, { csrf }),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.message).toBe("CSRF token validation failed");
    expect(mocks.assertSftpPathAccess).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("adds the response headers the proxy adds everywhere else, to answers and refusals alike", async () => {
    const stored = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );
    const refused = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }, { csrf: {} }),
      { params: params() },
    );

    expect(stored.status).toBe(200);
    expect(refused.status).toBe(403);
    for (const res of [stored, refused]) {
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
      expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
      expect(res.headers.get("Permissions-Policy")).toContain("camera=()");
    }
  });

  it("collapses a trailing slash on the target directory", async () => {
    await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root/" }),
      { params: params() },
    );
    expect(mocks.loadEnabledServerForSftp).toHaveBeenCalledWith("srv1", "team_1", { id: "srv1", teamId: "team_1" }, expect.anything());
    expect(mocks.uploadFile).toHaveBeenCalledWith("srv1", "/root/a.txt", expect.anything(), { host: "vps", signal: expect.anything() }, undefined);
  });

  it("checks the ACL against the composed destination, not the directory", async () => {
    await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root/sub" }),
      { params: params() },
    );
    expect(mocks.assertSftpPathAccess).toHaveBeenCalledWith({
      session: operator,
      serverId: "srv1",
      paths: ["/root/sub/a.txt"],
      mutation: true,
      signal: expect.anything(),
      target: { rootPath: "/home/deploy", ssh: { host: "vps" } },
    });
  });

  it("aborts when the scoped target cannot be loaded after reading the multipart body", async () => {
    const { BusinessError } = await import("@/lib/errors");
    mocks.loadEnabledServerForSftp.mockRejectedValueOnce(new BusinessError("endpoint changed"));
    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );
    expect(res.ok).toBe(false);
    expect(mocks.loadEnabledServerForSftp).toHaveBeenCalledWith("srv1", "team_1", expect.objectContaining({ teamId: "team_1" }), expect.anything());
    expect(mocks.assertSftpPathAccess).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("404s a server outside the caller's team without touching the filesystem", async () => {
    mocks.serverFindUnique.mockResolvedValue({ id: "srv1", teamId: "team_other" });

    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );

    expect(res.status).toBe(404);
    expect(mocks.assertSftpPathAccess).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("rejects a body whose declared length exceeds the cap before parsing it", async () => {
    const res = await uploadRoute.POST(
      multipartRequest(
        { file: { name: "a.txt", content: "content" }, path: "/root" },
        { contentLength: String(200 * 1024 * 1024) },
      ),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(413);
    expect(json.code).toBe("REQUEST_ENTITY_TOO_LARGE");
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("rejects a body with no declared length", async () => {
    const res = await uploadRoute.POST(
      multipartRequest(
        { file: { name: "a.txt", content: "content" }, path: "/root" },
        { contentLength: null },
      ),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(411);
    expect(json.code).toBe("BAD_REQUEST");
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it.each([
    ["file", { path: "/root" }],
    ["path", { file: { name: "a.txt", content: "content" } }],
  ])("400s when the %s field is missing", async (_field, fields) => {
    const res = await uploadRoute.POST(multipartRequest(fields), { params: params() });
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.code).toBe("MISSING_FIELD");
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("answers in the language of the page that sent the upload", async () => {
    // The route guards itself (multipart cannot go through withApiRoute), so it
    // ran outside the request's language: its own refusals were English and the
    // service's Chinese, whatever language the page was in.
    const send = (locale: string, fields: Parameters<typeof multipartRequest>[0]) =>
      uploadRoute.POST(multipartRequest(fields, { csrf: { cookie: `${CSRF_TOKEN}; vps-locale=${locale}`, header: CSRF_TOKEN } }), { params: params() });

    expect((await (await send("zh", { path: "/root" })).json()).message).toBe("表单数据缺少 file 字段");
    expect((await (await send("en", { path: "/root" })).json()).message).toBe("Missing 'file' field in form data");

    // A refusal worded by the service layer follows the page too.
    const { ForbiddenError } = await import("@/lib/errors");
    const { t } = await import("@/lib/i18n/service-translations");
    mocks.assertSftpPathAccess.mockImplementation(async () => {
      throw new ForbiddenError(t("backend.sftp.permissionDenied"));
    });
    const file = { name: "a.txt", content: "content" };
    expect((await (await send("zh", { file, path: "/root" })).json()).message).toBe("远程主机拒绝访问");
    expect((await (await send("en", { file, path: "/root" })).json()).message).toBe("Permission denied on remote host");
  });

  it("keeps a path-ACL rejection as 403 instead of a 500", async () => {
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.assertSftpPathAccess.mockRejectedValue(new ForbiddenError("outside home"));

    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/etc" }),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.message).toBe("outside home");
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("keeps a disabled-server rejection as 404 instead of a 500", async () => {
    const { NotFoundError } = await import("@/lib/errors");
    mocks.assertSftpPathAccess.mockRejectedValue(new NotFoundError("server disabled"));

    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );

    expect(res.status).toBe(404);
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });

  it("masks an unexpected transfer failure as a generic 500", async () => {
    mocks.uploadFile.mockRejectedValue(new Error("ssh2: EHOSTUNREACH 10.0.0.7:22"));

    const res = await uploadRoute.POST(
      multipartRequest({ file: { name: "a.txt", content: "content" }, path: "/root" }),
      { params: params() },
    );
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.code).toBe("INTERNAL_ERROR");
    expect(json.message).toBe("Upload failed");
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });
});
