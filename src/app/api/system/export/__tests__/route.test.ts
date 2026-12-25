import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /api/system/export
 *
 * This route hands out a whole workspace's configuration as a file, so the
 * tenant boundary is the query string: `mode=full` (secrets) and `scope=global`
 * (every team) are both platform-admin-only, enforced inside
 * `buildExportFile`. The route's job is to pass the caller's own
 * `currentTeamId` — never a client-supplied team — and to keep the service's
 * 403/400 refusals as 403/400 rather than a 500. Unknown values for either
 * parameter must fall back to the *narrow* option, not the broad one.
 */
const mocks = vi.hoisted(() => ({
  buildExportFile: vi.fn(),
  getExportSummary: vi.fn(),
  auditUserAction: vi.fn(),
  verifyStepUp: vi.fn(),
  guardCalls: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/system/export-step-up", () => ({ verifyExportStepUp: mocks.verifyStepUp }));

vi.mock("@/lib/system/export-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/system/export-service")>();
  return {
    ...actual,
    buildExportFile: mocks.buildExportFile,
    getExportSummary: mocks.getExportSummary,
  };
});

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));

vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: vi.fn(async (request: Request, options: any, handler: any) => {
    mocks.guardCalls.push(options);
    let body: unknown = undefined;
    if (options.bodySchema) {
      const parsed = options.bodySchema.safeParse(await request.clone().json().catch(() => undefined));
      if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
      body = parsed.data;
    }
    try {
      return await handler({ session, body });
    } catch (error) {
      // Mirror the real guard: an AppError keeps its own status.
      const status = (error as { status?: number }).status ?? options.errorStatus ?? 500;
      return Response.json({ error: (error as Error).message }, { status });
    }
  }),
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: async () => "en" }));

const session = {
  userId: "u_1",
  username: "op",
  roles: ["operator"] as string[],
  mustChangePassword: false,
  currentTeamId: "team_1",
};

const route = await import("../route");

const exportFile = {
  formatVersion: 1,
  exportMode: "standard",
  exportScope: "team",
  exportTeamId: "team_1",
  servers: [],
};

function get(query = "") {
  return new Request(`https://vch.example.com/api/system/export${query}`, { method: "GET" });
}

/** The full (secret-bearing) export: a POST with the account's current password. */
function post(body: Record<string, unknown>) {
  return new Request("https://vch.example.com/api/system/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /api/system/export", () => {
  beforeEach(() => {
    mocks.buildExportFile.mockReset();
    mocks.getExportSummary.mockReset();
    mocks.auditUserAction.mockReset();
    mocks.guardCalls.length = 0;
    mocks.verifyStepUp.mockReset();
    mocks.buildExportFile.mockResolvedValue(exportFile);
    mocks.getExportSummary.mockReturnValue({ servers: 0 });
    mocks.verifyStepUp.mockResolvedValue(true);
    session.roles = ["operator"];
  });

  it("requires platform management behind a write rate limit", async () => {
    await route.GET(get());
    expect(mocks.guardCalls[0]).toMatchObject({
      permission: "user:manage",
      rateLimit: { maxRequests: 30, windowMs: 60_000 },
    });
  });

  it("defaults to the narrow standard/team export", async () => {
    await route.GET(get());
    expect(mocks.buildExportFile).toHaveBeenCalledWith({
      sourceDomain: "vch.example.com",
      mode: "standard",
      scope: "team",
      teamId: "team_1",
      session,
    });
  });

  it.each([
    ["mode", "?mode=FULL", { mode: "standard" }],
    ["mode", "?mode=everything", { mode: "standard" }],
    ["scope", "?scope=GLOBAL", { scope: "team" }],
    ["scope", "?scope=all", { scope: "team" }],
    ["scope", "?scope=", { scope: "team" }],
  ])("falls back to the narrow %s for an unrecognised value", async (_k, query, expected) => {
    await route.GET(get(query));
    expect(mocks.buildExportFile).toHaveBeenCalledWith(expect.objectContaining(expected));
  });

  it("forwards the exact opt-in scope so the service can enforce it", async () => {
    await route.GET(get("?scope=global"));
    expect(mocks.buildExportFile).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "standard", scope: "global" }),
    );
  });

  it("refuses a full export as a link: secrets take the current password, sent in a POST (S5-P2-7)", async () => {
    const res = await route.GET(get("?mode=full&scope=global"));
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect((await res.json()).error).toMatch(/password/i);
    expect(mocks.buildExportFile).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("runs a full export only after the current password is verified, and audits it as critical and apart", async () => {
    session.roles = ["admin"];
    mocks.buildExportFile.mockResolvedValue({ ...exportFile, exportMode: "full", exportScope: "global", exportTeamId: null });
    const res = await route.POST(post({ mode: "full", scope: "global", currentPassword: "correct horse" }));
    expect(res.status).toBe(200);
    expect(mocks.verifyStepUp).toHaveBeenCalledWith(session, "correct horse");
    expect(mocks.guardCalls[0]).toMatchObject({ permission: "user:manage", rateLimit: { maxRequests: 10, windowMs: 15 * 60 * 1000 } });
    expect(mocks.buildExportFile).toHaveBeenCalledWith(expect.objectContaining({ mode: "full", scope: "global", teamId: "team_1" }));
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u_1",
      "system.export.full",
      expect.objectContaining({ exportMode: "full", exportScope: "global" }),
      "CRITICAL",
      null,
    );
  });

  it("exports nothing for a wrong password, and records the refused confirmation as a warning", async () => {
    session.roles = ["admin"];
    mocks.verifyStepUp.mockResolvedValue(false);
    const res = await route.POST(post({ mode: "full", scope: "team", currentPassword: "wrong" }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/password/i);
    expect(mocks.buildExportFile).not.toHaveBeenCalled();
    // Filed under the export's own action (no new audit code), told apart by its outcome and severity.
    expect(mocks.auditUserAction).toHaveBeenCalledTimes(1);
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u_1",
      "system.export.full",
      { outcome: "step_up_denied", reason: "password_incorrect", exportMode: "full", exportScope: "team", sourceDomain: "vch.example.com" },
      "WARNING",
      "team_1",
    );
    // The password itself is never written down.
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain("wrong");
  });

  it("records a confirmation that was refused outright (stale session, challenge budget used up) and keeps its status", async () => {
    session.roles = ["admin"];
    mocks.verifyStepUp.mockRejectedValue(Object.assign(new Error("too many attempts"), { status: 429 }));
    const res = await route.POST(post({ mode: "full", scope: "global", currentPassword: "whatever" }));
    expect(res.status).toBe(429);
    expect(mocks.buildExportFile).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u_1",
      "system.export.full",
      expect.objectContaining({ outcome: "step_up_denied", reason: "refused", exportScope: "global" }),
      "WARNING",
      "team_1",
    );
  });

  it("refuses a non-administrator before looking at the password, and a body without one", async () => {
    const refused = await route.POST(post({ mode: "full", scope: "team", currentPassword: "anything" }));
    expect(refused.status).toBe(403);
    expect(mocks.verifyStepUp).not.toHaveBeenCalled();
    session.roles = ["admin"];
    expect((await route.POST(post({ mode: "full", scope: "team" }))).status).toBe(400);
    expect((await route.POST(post({ mode: "standard", scope: "team", currentPassword: "x" }))).status).toBe(400);
    expect(mocks.buildExportFile).not.toHaveBeenCalled();
  });

  it("scopes the export to the caller's own team, ignoring a teamId in the query", async () => {
    await route.GET(get("?teamId=team_victim"));
    expect(mocks.buildExportFile).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: "team_1" }),
    );
  });

  it("reserves room for import options and refuses a multibyte attachment one byte over the limit", async () => {
    const { CONFIG_MAX_FILE_BYTES, CONFIG_IMPORT_MAX_BODY_BYTES } = await import("@/lib/system/config-format");
    const fixed = Buffer.byteLength(JSON.stringify({ value: "" }, null, 2));
    const text = "界".repeat(Math.floor((CONFIG_MAX_FILE_BYTES - fixed) / 3)) + "x".repeat((CONFIG_MAX_FILE_BYTES - fixed) % 3);
    mocks.buildExportFile.mockResolvedValueOnce({ value: text }).mockResolvedValueOnce({ value: text + "x" });
    const ok = await route.GET(get());
    expect(ok.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify({ file: await ok.json(), dryRun: false, importUsers: true, importSettings: true, overwriteExisting: true }))).toBeLessThan(CONFIG_IMPORT_MAX_BODY_BYTES);
    const refused = await route.GET(get());
    expect(refused.status).toBe(413);
    expect(refused.headers.has("Content-Disposition")).toBe(false);
    expect((await refused.json()).error).toBeTruthy();
  });

  it("returns the file as a pretty-printed JSON attachment", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-31T12:34:56.000Z"));
    let res: Response;
    try {
      res = await route.GET(get());
    } finally {
      vi.useRealTimers();
    }

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="vch-config-team-2026-08-31-12-34-56.json"',
    );
    const text = await res.text();
    expect(text).toContain('\n  "formatVersion": 1');
    expect(JSON.parse(text)).toMatchObject({ exportScope: "team" });
  });

  it("names the file after the scope the service actually applied", async () => {
    // The service may downgrade or confirm the scope; the filename must follow
    // the file, not the request, or a team export could be labelled global.
    mocks.buildExportFile.mockResolvedValue({ ...exportFile, exportScope: "global", exportTeamId: null });
    const res = await route.GET(get("?scope=global"));
    expect(res.headers.get("Content-Disposition")).toContain("vch-config-global-");
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u_1",
      "system.export",
      expect.objectContaining({ exportScope: "global", exportTeamId: null }),
      undefined,
      null,
    );
  });

  it("audits the export with the applied mode/scope and the record counts", async () => {
    mocks.getExportSummary.mockReturnValue({ servers: 3, storageNodes: 1 });
    await route.GET(get("?mode=standard"));
    expect(mocks.auditUserAction).toHaveBeenCalledWith(
      "u_1",
      "system.export",
      {
        sourceDomain: "vch.example.com",
        exportMode: "standard",
        exportScope: "team",
        exportTeamId: "team_1",
        recordCounts: { servers: 3, storageNodes: 1 },
      },
      undefined,
      "team_1",
    );
  });

  it("keeps a platform-admin refusal as 403 and writes no audit entry", async () => {
    const { ForbiddenError } = await import("@/lib/errors");
    mocks.buildExportFile.mockRejectedValue(
      new ForbiddenError("full export with secrets requires platform admin"),
    );

    const res = await route.GET(get("?scope=global"));
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.error).toBe("full export with secrets requires platform admin");
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("keeps a validation refusal as 400", async () => {
    const { ValidationError } = await import("@/lib/errors");
    mocks.buildExportFile.mockRejectedValue(new ValidationError("no team selected"));
    const res = await route.GET(get());
    expect(res.status).toBe(400);
  });

  it("returns 413 when the export collector hits the streaming byte budget", async () => {
    const { ExportTooLargeError } = await import("@/lib/system/export-service");
    mocks.buildExportFile.mockRejectedValue(new ExportTooLargeError(1024 * 1024));
    const res = await route.GET(get());
    expect(res.status).toBe(413);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("says an oversized export in megabytes and in its own words, not as the import's message with raw bytes (S5-P2-7)", async () => {
    const { ExportTooLargeError } = await import("@/lib/system/export-service");
    mocks.buildExportFile.mockRejectedValue(new ExportTooLargeError(1024 * 1024));
    const { error } = await (await route.GET(get())).json();
    expect(error).toBe("The exported configuration is larger than 32.0 MB, more than an import accepts, so no file was made. Export one customer's configuration instead.");
    expect(error).not.toMatch(/\d{6,} B|cannot be imported|systemConfig\./);
  });

  it("lets an unexpected failure reach the guard as a 500", async () => {
    mocks.buildExportFile.mockRejectedValue(new Error("db down"));
    const res = await route.GET(get());
    expect(res.status).toBe(500);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });
});
