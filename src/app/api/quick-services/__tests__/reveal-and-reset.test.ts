/**
 * Initial quick-service credentials: shown as often as needed until the operator acknowledges them,
 * and replaceable by a credential reset where a new container changes them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiPermission: vi.fn(),
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  readInstallReveal: vi.fn(),
  acknowledgeInstallReveal: vi.fn(),
  enqueueQuickServiceJob: vi.fn(),
  auditUserAction: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/auth/api-token-verification", async original => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession }));
vi.mock("@/lib/quick-service/install-reveal", () => ({
  readInstallReveal: mocks.readInstallReveal,
  acknowledgeInstallReveal: mocks.acknowledgeInstallReveal,
}));
vi.mock("@/lib/quick-service/job-worker", () => ({ enqueueQuickServiceJob: mocks.enqueueQuickServiceJob }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {} }));

const route = await import("../[slug]/route");

const REF = "3f2c1b5e-8a4d-4c1e-9b7a-2d6f0e1c3a45";
const patch = (slug: string, body: unknown) => route.PATCH(new Request(`http://local/api/quick-services/${slug}`, {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params: Promise.resolve({ slug }) });
const notice = { accessUrl: "http://hub.example:9000", credentials: [{ label: "Initial password", value: "s3cret-value" }], notes: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiPermission.mockResolvedValue({
    session: { userId: "u1", username: "alice", roles: ["admin"], mustChangePassword: false, currentTeamId: null },
  });
  mocks.enqueueQuickServiceJob.mockResolvedValue({ job: { id: "job_1", status: "PENDING" }, taskId: "job:job_1", reused: false });
});

describe("PATCH /api/quick-services/[slug] · reveal", () => {
  it.each(["reveal", "reveal_ack", "reset_credentials"])("reserves %s for an interactive operator", async action => {
    mocks.verifyApiToken.mockResolvedValueOnce({
      userId: "u1", teamId: "team", tokenId: "token", scopes: ["docker:manage", "command:execute"], approvalMode: "never",
    });
    mocks.loadApiTokenOwnerSession.mockResolvedValueOnce({ userId: "u1", currentTeamId: "team", roles: ["admin"] });
    const request = new Request("http://local/api/quick-services/minio", {
      method: "PATCH", headers: { authorization: "Bearer whr_operator", "content-type": "application/json" },
      body: JSON.stringify({ action, serverId: "node", ref: REF }),
    });
    const response = await route.PATCH(request, { params: Promise.resolve({ slug: "minio" }) });
    expect(response.status).toBe(403);
    expect(mocks.loadApiTokenOwnerSession).toHaveBeenCalledWith("u1", "team");
    expect(mocks.readInstallReveal).not.toHaveBeenCalled();
    expect(mocks.acknowledgeInstallReveal).not.toHaveBeenCalled();
    expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
  });

  it("shows the details with their expiry and does not use them up", async () => {
    mocks.readInstallReveal.mockResolvedValue({ notice, expiresAt: new Date("2026-12-09T10:00:00.000Z") });
    const first = await patch("minio", { action: "reveal", ref: REF });
    const second = await patch("minio", { action: "reveal", ref: REF });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ notice, expiresAt: "2026-12-09T10:00:00.000Z" });
    expect(await second.json()).toMatchObject({ notice });
    expect(mocks.readInstallReveal).toHaveBeenCalledWith(REF, { userId: "u1", slug: "minio", serverId: null, teamId: null }, expect.objectContaining({ userId: "u1" }));
    expect(mocks.acknowledgeInstallReveal).not.toHaveBeenCalled();
    // Who looked at a generated password is on record, the password is not.
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "quick_service.credentials.viewed", { slug: "minio", instanceKey: "hub-host", serverId: null }, undefined, null);
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain("s3cret-value");
  });

  it("deletes them only on the operator's acknowledgement", async () => {
    mocks.acknowledgeInstallReveal.mockResolvedValue(undefined);
    const response = await patch("minio", { action: "reveal_ack", ref: REF });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acknowledged: true });
    expect(mocks.acknowledgeInstallReveal).toHaveBeenCalledWith(REF, { userId: "u1", slug: "minio", serverId: null, teamId: null }, expect.anything());
    expect(mocks.readInstallReveal).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "quick_service.credentials.acknowledged", expect.objectContaining({ slug: "minio" }), undefined, null);
  });

  it("passes on why the details cannot be shown, and needs a well-formed reference", async () => {
    const { NotFoundError } = await import("@/lib/errors");
    mocks.readInstallReveal.mockRejectedValue(new NotFoundError("The sign-in details are unavailable"));
    const gone = await patch("minio", { action: "reveal", ref: REF });
    expect(gone.status).toBe(404);
    expect(JSON.stringify(await gone.json())).toContain("The sign-in details are unavailable");
    expect((await patch("minio", { action: "reveal", ref: "not-a-uuid" })).status).toBe(400);
    expect((await patch("minio", { action: "reveal_ack" })).status).toBe(400);
  });
});

describe("PATCH /api/quick-services/[slug] · reset_credentials", () => {
  it("queues the reset for an app whose password a new container replaces, with a WARNING audit entry", async () => {
    const response = await patch("minio", { action: "reset_credentials" });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ success: true, queued: true, taskId: "job:job_1" });
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({
      createdBy: "u1", payload: { action: "reset_credentials", slug: "minio", instanceKey: "hub-host", serverId: null },
    }));
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "quick_service.credentials.reset", { slug: "minio", instanceKey: "hub-host", serverId: null }, "WARNING", null);
  });

  it("refuses apps where it would report a password that does not work", async () => {
    for (const slug of ["photoprism", "nextcloud"]) {
      const response = await patch(slug, { action: "reset_credentials" });
      expect(response.status).toBe(400);
    }
    expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("does not audit a second reset that only joined the queued one", async () => {
    mocks.enqueueQuickServiceJob.mockResolvedValue({ job: { id: "job_1", status: "PENDING" }, taskId: "job:job_1", reused: true });
    expect((await patch("alist", { action: "reset_credentials" })).status).toBe(202);
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });
});
