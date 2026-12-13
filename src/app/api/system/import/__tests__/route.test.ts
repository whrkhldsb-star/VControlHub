import { beforeEach, describe, expect, it, vi } from "vitest";

const { guardMock, importMock, auditMock } = vi.hoisted(() => ({
  guardMock: { roles: ["admin"] as string[], options: undefined as unknown },
  importMock: { previewImport: vi.fn(), executeImport: vi.fn() },
  auditMock: vi.fn(),
}));

// The real guard's bodySchema check is not what these tests are about — the
// handler receives the raw JSON so the authorization gate can be exercised
// against both an admin and a plain `user:manage` holder.
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (
    request: Request,
    options: unknown,
    handler: (ctx: { session: unknown; body: unknown }) => Promise<Response>,
  ) => {
    guardMock.options = options;
    const body = await request.clone().json().catch(() => undefined);
    try {
      return await handler({
        session: {
          userId: "u_1",
          username: "someone",
          roles: guardMock.roles,
          mustChangePassword: false,
          currentTeamId: "team_1",
        },
        body,
      });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return new Response(JSON.stringify({ error: (error as Error).message }), { status });
    }
  },
}));
vi.mock("@/lib/system/import-service", () => importMock);
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: auditMock }));

import { POST } from "../route";

function importRequest(body: unknown) {
  return new Request("http://local/api/system/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const FILE = { schemaVersion: 1, sourceDomain: "other.example.com", tables: {} };

describe("POST /api/system/import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    guardMock.roles = ["admin"];
    importMock.previewImport.mockResolvedValue({ totalRecords: 3 });
    importMock.executeImport.mockResolvedValue({
      created: 1,
      updated: 0,
      skipped: 0,
      errors: [],
    });
  });

  it("lets a platform admin execute an import", async () => {
    const response = await POST(importRequest({ dryRun: false, file: FILE }));
    expect(response.status).toBe(200);
    expect(importMock.executeImport).toHaveBeenCalledOnce();
  });

  it("only reports fixed failure codes and audits the rollback globally without batch values", async () => {
    const raw = "database diagnostics with a confidential fixture value";
    importMock.executeImport.mockResolvedValueOnce({ created: 0, updated: 0, skipped: 2, errors: ["IMPORT_FAILED.users", raw], rolledBack: true });
    const response = await POST(importRequest({ dryRun: false, file: FILE }));
    expect(response.status).toBe(400);
    expect((await response.json()).result.errors).toEqual(["IMPORT_FAILED.users", "IMPORT_FAILED.transaction"]);
    expect(auditMock).toHaveBeenCalledWith("u_1", "system.import", { created: 0, updated: 0, skipped: 2, errorCount: 2, overwriteExisting: false }, "WARNING", null);
  });

  it("S5-P1-3 · returns the failing step and a typed error's reason with the rollback, never raw database text", async () => {
    importMock.executeImport.mockResolvedValueOnce({
      created: 0, updated: 0, skipped: 2, errors: ["IMPORT_FAILED.teams"], rolledBack: true,
      failure: { stage: "teams", reason: "Customers referenced by the file do not exist: team_x" },
    });
    const safe = await POST(importRequest({ dryRun: false, file: FILE }));
    expect(safe.status).toBe(400);
    expect(await safe.json()).toMatchObject({
      error: "IMPORT_ROLLED_BACK",
      failure: { stage: "teams", reason: "Customers referenced by the file do not exist: team_x" },
    });
    expect(auditMock).toHaveBeenLastCalledWith("u_1", "system.import", expect.objectContaining({ failedStage: "teams" }), "WARNING", null);

    // A stage name the route does not know is not echoed back.
    importMock.executeImport.mockResolvedValueOnce({ created: 0, updated: 0, skipped: 0, errors: ["IMPORT_FAILED.users"], rolledBack: true, failure: { stage: "SELECT * FROM users" } });
    expect((await (await POST(importRequest({ dryRun: false, file: FILE }))).json()).failure).toEqual({ stage: "transaction" });
  });

  it("S5-P1-3 · a preview failure keeps a typed error's reason and redacts everything else", async () => {
    const { ValidationError } = await import("@/lib/errors");
    importMock.previewImport.mockRejectedValueOnce(new ValidationError("The file references an unknown identity template"));
    const typed = await POST(importRequest({ dryRun: true, file: FILE }));
    expect(typed.status).toBe(400);
    expect(await typed.json()).toEqual({ error: "IMPORT_PREVIEW_FAILED", failure: { stage: "preview", reason: "The file references an unknown identity template" } });

    importMock.previewImport.mockRejectedValueOnce(new Error('duplicate key value violates unique constraint "users_username_key"'));
    const raw = await POST(importRequest({ dryRun: true, file: FILE }));
    expect(raw.status).toBe(400);
    const body = await raw.json();
    expect(body).toEqual({ error: "IMPORT_PREVIEW_FAILED", failure: { stage: "preview" } });
    expect(JSON.stringify(body)).not.toContain("users_username_key");
  });

  it("accepts the project's own large exports instead of the generic 1 MiB body limit", async () => {
    await POST(importRequest({ dryRun: true, file: FILE }));
    const { CONFIG_IMPORT_MAX_BODY_BYTES } = await import("@/lib/system/config-schema");
    expect(guardMock.options).toMatchObject({ maxBodyBytes: CONFIG_IMPORT_MAX_BODY_BYTES });
    // 110 templates of 10,000 characters already exceed 1 MiB.
    expect(CONFIG_IMPORT_MAX_BODY_BYTES).toBeGreaterThan(110 * 10_000 * 4);
  });

  it("refuses a caller who holds user:manage without the admin role", async () => {
    // A direct per-user grant can carry user:manage; an import writes the global
    // RBAC catalog and trusts the file's teamId, so it must not be enough.
    guardMock.roles = ["operator"];

    const response = await POST(importRequest({ dryRun: false, file: FILE }));

    expect(response.status).toBe(403);
    expect(importMock.executeImport).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("refuses the dry-run preview for the same caller", async () => {
    guardMock.roles = ["storage_manager"];

    const response = await POST(importRequest({ dryRun: true, file: FILE }));

    expect(response.status).toBe(403);
    expect(importMock.previewImport).not.toHaveBeenCalled();
  });

  it("reports a rolled-back import as a failure rather than success", async () => {
    importMock.executeImport.mockResolvedValue({
      created: 0,
      updated: 0,
      skipped: 0,
      errors: ["Transaction failed: boom"],
      rolledBack: true,
    });

    const response = await POST(importRequest({ dryRun: false, file: FILE }));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe("IMPORT_ROLLED_BACK");
  });
});
