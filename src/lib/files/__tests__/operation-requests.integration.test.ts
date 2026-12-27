// @vitest-environment node
import { randomUUID } from "node:crypto";
import pg from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { storageAccessDeniedCopy } from "@/lib/storage";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { enqueueFileOperation } from "../operation-requests";
import type { FileOperationInput } from "../operation-schema";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("file operation admission (PostgreSQL)", () => {
  const id = randomUUID(), other = id + "-foreign";
  const target = id + "-target", linux = id + "-linux", unrestricted = id + "-unrestricted";
  const file = (storageNodeId: string, relativePath: string) => ({
    id: randomUUID(), storageNodeId, relativePath, name: relativePath.split("/").at(-1)!,
    entryType: "FILE" as const, size: BigInt(128),
  });
  const sources = Array.from({ length: 1_000 }, (_, n) => file(id, `Library/Input/${n}.txt`));
  const readonly = file(id, "Library/readonly.txt");
  const invalid = file(id, "Library/Input/ padded.txt");
  const sameNode = file(target, "dest/already-here.txt");
  const wrongCase = file(linux, "Library/input.txt");
  const open = file(unrestricted, "untagged.txt");
  const foreign = file(other, "foreign.txt");
  let member: SessionPayload;
  const request = (action: FileOperationInput["action"], fileEntryIds: string[], targetNodeId?: string): FileOperationInput => ({
    requestId: randomUUID(), action, fileEntryIds, targetNodeId, targetDir: "dest", policy: "rename",
  });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [id, other].map(team => ({ id: team, name: team, slug: team })) });
    await prisma.identityTemplate.create({ data: { id, name: id, permissions: ["storage:read", "storage:write", "storage:delete"] } });
    await prisma.user.create({ data: {
      id, username: id, passwordHash: "unused", status: "ACTIVE", mustChangePassword: false,
      teamMembership: { create: { teamId: id, identityTemplateId: id } },
    } });
    member = (await loadJobOwnerSession(id, id))!;
    expect(member.roles).toEqual([]);
    expect(member.permissions).not.toContain("storage:manage-node");
    await prisma.storageNode.createMany({ data: [id, target, linux, unrestricted, other].map(node => ({
      id: node, name: node, driver: "SFTP" as const, basePath: node === id ? "C:/files" : "/files",
      teamId: node === other ? other : id,
    })) });
    await prisma.userStorageAccess.createMany({ data: [
      { userId: id, storageNodeId: id, pathPrefix: "library", canRead: true },
      { userId: id, storageNodeId: id, pathPrefix: "library/input", canRead: false, canWrite: true, canDelete: true },
      { userId: id, storageNodeId: linux, pathPrefix: "library", canRead: true },
      { userId: id, storageNodeId: target, pathPrefix: "dest", canRead: true, canWrite: true, quotaBytes: BigInt(1) },
    ] });
    await prisma.fileEntry.createMany({ data: [...sources, readonly, invalid, sameNode, wrongCase, open, foreign] });
  });

  it.each(["copy", "move", "delete"] as const)("keeps the SQL budget flat for 1, 100 and 1000 entries on %s", async action => {
    const queries = vi.spyOn(pg.Client.prototype, "query");
    try {
      const totals: number[] = [];
      for (const count of [1, 100, 1_000]) {
        const body = request(action, sources.slice(0, count).map(row => row.id), action === "delete" ? undefined : target);
        queries.mockClear();
        await enqueueFileOperation(member, body, "en");
        const sql = queries.mock.calls.map(([query]) => typeof query === "string" ? query : (query as { text?: string }).text ?? "");
        expect(sql.filter(statement => statement.includes('"user_storage_access"'))).toHaveLength(action === "delete" ? 1 : 2);
        totals.push(sql.filter(statement => /^\s*SELECT\b/i.test(statement)).length);
      }
      expect(totals[0]).toBeGreaterThan(0);
      expect(new Set(totals).size).toBe(1);
    } finally { queries.mockRestore(); }
  });

  it("requires delete only when leaving a node and applies the role on a node without grants", async () => {
    const ids = [open.id, sameNode.id];
    await expect(enqueueFileOperation(member, request("move", ids, target), "en")).resolves.toHaveProperty("id");
    const noDelete: SessionPayload = { ...member, permissions: ["storage:read", "storage:write"] };
    await expect(enqueueFileOperation(noDelete, request("move", [sameNode.id], target), "en")).resolves.toHaveProperty("id");
    await expect(enqueueFileOperation(noDelete, request("move", ids, target), "en"))
      .rejects.toMatchObject({ status: 403, message: storageAccessDeniedCopy("no_permission") });
  });

  it("retains target, delete and ordinary source error precedence", async () => {
    const invalidMove = request("move", [invalid.id], target);
    await expect(enqueueFileOperation(member, { ...invalidMove, targetNodeId: other }, "en")).rejects.toMatchObject({ status: 404 });
    await expect(enqueueFileOperation(member, { ...invalidMove, targetDir: "blocked" }, "en"))
      .rejects.toMatchObject({ status: 403, message: storageAccessDeniedCopy("no_access") });
    await expect(enqueueFileOperation(member, invalidMove, "en"))
      .rejects.toMatchObject({ status: 403, message: storageAccessDeniedCopy("path_not_allowed") });
    await expect(enqueueFileOperation(member, request("move", [readonly.id], target), "en"))
      .rejects.toMatchObject({ status: 403, message: storageAccessDeniedCopy("no_access") });
    await expect(enqueueFileOperation(member, request("move", [readonly.id]), "en"))
      .rejects.toMatchObject({ status: 403, message: apiCopy("apiCopy.files.op.unavailable") });
    await expect(enqueueFileOperation(member, request("copy", [readonly.id]), "en")).resolves.toHaveProperty("id");
  });

  it("keeps Linux names case-sensitive, scopes every source and respects an administrator's selection", async () => {
    await expect(enqueueFileOperation(member, request("copy", [open.id, wrongCase.id]), "en")).rejects.toMatchObject({ status: 403 });
    const admin: SessionPayload = { ...member, roles: ["admin"] };
    await expect(enqueueFileOperation(admin, request("copy", [wrongCase.id]), "en")).resolves.toHaveProperty("id");
    const mixed = request("copy", [open.id, foreign.id]);
    await expect(enqueueFileOperation(member, mixed, "en")).rejects.toMatchObject({ status: 404 });
    await expect(enqueueFileOperation(admin, mixed, "en")).rejects.toMatchObject({ status: 404 });
    const job = await enqueueFileOperation({ ...admin, currentTeamId: null }, mixed, "en");
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).teamId).toBeNull();
  });
});
