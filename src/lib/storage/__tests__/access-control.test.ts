import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageWriteCapacity,
  largestAllowedWrite,
  parseNullableBigIntInput,
} from "../access-control";
import type { SessionPayload } from "@/lib/auth/session";

vi.mock("@/lib/db", () => ({
  prisma: {
    userStorageAccess: { findMany: vi.fn() },
    fileEntry: { findMany: vi.fn(), findFirst: vi.fn(async () => null), aggregate: vi.fn() },
    storageNode: {
      findFirst: vi.fn(async (args: { where?: { id?: string } } = {}) => ({ id: args.where?.id ?? "node-1" })),
      findMany: vi.fn(async (args: { where?: { id?: { in?: string[] } } } = {}) => {
        const ids = args.where?.id?.in ?? ["node-1"];
        return ids.map((id: string) => ({ id }));
      }),
    },
  },
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));

const { prisma } = await import("@/lib/db");

const baseSession = {
  userId: "user-1",
  username: "alice",
  roles: ["operator"],
  mustChangePassword: false,
  currentTeamId: null,
} satisfies SessionPayload;

describe("storage access control", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.userStorageAccess.findMany).mockReset().mockResolvedValue([]);
    vi.mocked(prisma.fileEntry.aggregate).mockReset();
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValue({ id: "node-1" } as never);
    vi.mocked(prisma.storageNode.findMany).mockImplementation((async (args?: any) => {
      const ids = args?.where?.id?.in ?? ["node-1"];
      return ids.map((id: string) => ({ id }));
    }) as never);
  });

  it("denies access when storage node is outside team scope", async () => {
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce(null as never);
    await expect(assertStorageAccess({
      session: { ...baseSession, currentTeamId: "team-a", roles: ["operator"] },
      storageNodeId: "foreign-node",
      relativePath: "docs/a.txt",
      operation: "read",
    })).resolves.toMatchObject({ allowed: false });
    expect(prisma.userStorageAccess.findMany).not.toHaveBeenCalled();
  });

  it("does not apply a visible node's role fallback to an invisible node in the same batch", async () => {
    vi.mocked(prisma.storageNode.findMany).mockResolvedValueOnce([{ id: "visible" }] as never);
    const capabilities = await getStorageAccessCapabilities({
      session: { ...baseSession, currentTeamId: "team-a", roles: [], permissions: ["storage:read"] },
      targets: [{ storageNodeId: "visible" }, { storageNodeId: "outside" }],
    });
    expect(capabilities.get("visible:")).toEqual({ canRead: true, canWrite: false, canDelete: false });
    expect(capabilities.get("outside:")).toEqual({ canRead: false, canWrite: false, canDelete: false });
    expect(prisma.userStorageAccess.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: baseSession.userId, storageNodeId: { in: ["visible"] } },
    }));
  });

  it("quarantines unassigned storage nodes instead of sharing them across teams", async () => {
    // Regression: the node lookup used the loose teamWhere, whose
    // `{ teamId: null }` arm made every unassigned node reachable by any
    // team's storage_manager. The scope must now quarantine them.
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValue([]);
    await assertStorageAccess({
      session: { ...baseSession, currentTeamId: "team-a", roles: ["operator"] },
      storageNodeId: "legacy-node",
      relativePath: "docs/a.txt",
      operation: "read",
    });
    expect(vi.mocked(prisma.storageNode.findFirst).mock.calls.at(-1)![0]?.where).toEqual({
      id: "legacy-node",
      teamId: "team-a",
      team: { deletedAt: null },
    });

    await assertStorageAccess({
      session: baseSession,
      storageNodeId: "legacy-node",
      relativePath: "docs/a.txt",
      operation: "read",
    });
    expect(vi.mocked(prisma.storageNode.findFirst).mock.calls.at(-1)![0]?.where).toEqual({
      id: "legacy-node", teamId: { in: [] }, AND: { teamId: { in: [] } },
    });

    await assertStorageAccess({
      session: { ...baseSession, roles: ["admin"] },
      storageNodeId: "legacy-node",
      relativePath: "docs/a.txt",
      operation: "read",
    });
    // All customers, but not an archived customer's files until it is restored.
    expect(vi.mocked(prisma.storageNode.findFirst).mock.calls.at(-1)![0]?.where).toEqual({
      id: "legacy-node",
      team: { isNot: { deletedAt: { not: null } } },
    });
  });

  it("applies the template's permissions to a node the account has no grants on", async () => {
    vi.mocked(prisma.storageNode.findFirst).mockResolvedValueOnce({ id: "node-1" } as never);
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([]);

    await expect(assertStorageAccess({
      session: baseSession,
      storageNodeId: "node-1",
      relativePath: "docs/a.txt",
      operation: "read",
    })).resolves.toMatchObject({ allowed: true });
  });

  it("still requires the operation permission on a node without grants", async () => {
    const readOnly = { ...baseSession, roles: [], permissions: ["storage:read"] } satisfies SessionPayload;
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValue([]);

    await expect(assertStorageAccess({
      session: readOnly,
      storageNodeId: "node-1",
      relativePath: "docs/report.txt",
      operation: "write",
    })).resolves.toMatchObject({ allowed: false, reason: "no_permission" });
    await expect(getStorageAccessCapabilities({
      session: readOnly,
      targets: [{ storageNodeId: "node-1", relativePath: "docs/report.txt" }],
    })).resolves.toEqual(new Map([
      ["node-1:docs/report.txt", { canRead: true, canWrite: false, canDelete: false }],
    ]));
  });

  it("does not match padded paths or padded stored prefixes to a different grant", async () => {
    const grant = {
      id: "g", userId: "user-1", storageNodeId: "node-1", pathPrefix: "public",
      canRead: true, canWrite: false, canDelete: false, quotaBytes: null, maxFileBytes: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const read = (relativePath: string) => assertStorageAccess({
      session: baseSession, storageNodeId: "node-1", relativePath, operation: "read",
    });
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValue([grant]);
    for (const name of [" public/secret", "public /secret", "public/secret "]) {
      await expect(read(name)).resolves.toMatchObject({ allowed: false });
    }
    await expect(read("public/two words")).resolves.toMatchObject({ allowed: true });
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([{ ...grant, pathPrefix: "public " }]);
    await expect(read("public/secret")).resolves.toMatchObject({ allowed: false });
  });

  it("denies paths outside explicit grants", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([
      {
        id: "grant-1",
        userId: "user-1",
        storageNodeId: "node-1",
        pathPrefix: "team-a",
        canRead: true,
        canWrite: false,
        canDelete: false,
        quotaBytes: null,
        maxFileBytes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await expect(assertStorageAccess({
      session: baseSession,
      storageNodeId: "node-1",
      relativePath: "team-a/../secret.txt",
      operation: "read",
    })).resolves.toMatchObject({ allowed: false });
  });

  it("enforces max file size and quota on writes", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([
      {
        id: "grant-1",
        userId: "user-1",
        storageNodeId: "node-1",
        pathPrefix: "team-a",
        canRead: true,
        canWrite: true,
        canDelete: false,
        quotaBytes: BigInt(100),
        maxFileBytes: BigInt(60),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValueOnce({ _sum: { size: BigInt(50) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);

    await expect(assertStorageAccess({
      session: baseSession,
      storageNodeId: "node-1",
      relativePath: "team-a/new.txt",
      operation: "write",
      writeBytes: 55,
    })).resolves.toMatchObject({ allowed: false, reason: "quota_exceeded" });
    expect(prisma.fileEntry.aggregate).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node-1",
        entryType: "FILE",
        OR: [
          { relativePath: "team-a" },
          { relativePath: { startsWith: "team-a/" } },
        ],
      },
      _sum: { size: true },
    });
    expect(prisma.fileEntry.findMany).not.toHaveBeenCalled();
  });

  it("returns a quota guard when write is within quota", async () => {
    const { acquireAdvisoryLock } = await import("@/lib/concurrency/advisory-lock");
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([
      {
        id: "grant-1",
        userId: "user-1",
        storageNodeId: "node-1",
        pathPrefix: "team-a",
        canRead: true,
        canWrite: true,
        canDelete: false,
        quotaBytes: BigInt(100),
        maxFileBytes: BigInt(60),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValueOnce({ _sum: { size: BigInt(20) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);

    const decision = await assertStorageAccess({
      session: baseSession,
      storageNodeId: "node-1",
      relativePath: "team-a/new.txt",
      operation: "write",
      writeBytes: 30,
    });
    expect(decision).toMatchObject({ allowed: true, matchedGrantId: "grant-1" });
    expect(typeof decision.releaseQuotaGuard).toBe("function");
    expect(acquireAdvisoryLock).toHaveBeenCalledWith("storage-quota", "node-1");
    await decision.releaseQuotaGuard?.();
  });

  const quotaGrant = (overrides: Record<string, unknown> = {}) => ({
    id: "grant-1", userId: "user-1", storageNodeId: "node-1", pathPrefix: "team-a",
    canRead: true, canWrite: true, canDelete: false,
    quotaBytes: BigInt(100), maxFileBytes: BigInt(60), createdAt: new Date(), updatedAt: new Date(),
    ...overrides,
  });

  it("holds each moved file, not the folder's total, to the per-file limit", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant({ quotaBytes: null })]);
    await expect(assertStorageAccess({
      session: baseSession, storageNodeId: "node-1", relativePath: "team-a/folder", operation: "write",
      writeBytes: 90, largestFileBytes: 40,
    })).resolves.toMatchObject({ allowed: true });
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant({ quotaBytes: null })]);
    await expect(assertStorageAccess({
      session: baseSession, storageNodeId: "node-1", relativePath: "team-a/folder", operation: "write",
      writeBytes: 90, largestFileBytes: 70,
    })).resolves.toMatchObject({ allowed: false, reason: "file_too_large" });
  });

  it("does not count a move inside one grant against its quota twice", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant()]);
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValue({ _sum: { size: BigInt(95) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);
    await expect(assertStorageAccess({
      session: baseSession, storageNodeId: "node-1", relativePath: "team-a/b/file.bin", operation: "write",
      writeBytes: 50, movedFrom: "team-a/a/file.bin",
    })).resolves.toMatchObject({ allowed: true });
    // Moving in from outside the grant adds to it.
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant()]);
    await expect(assertStorageAccess({
      session: baseSession, storageNodeId: "node-1", relativePath: "team-a/b/file.bin", operation: "write",
      writeBytes: 50, movedFrom: "elsewhere/file.bin",
    })).resolves.toMatchObject({ allowed: false, reason: "quota_exceeded" });
  });

  it("reports what a download may still add: the per-file limit and the quota left", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant()]);
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValueOnce({ _sum: { size: BigInt(70) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);
    const capacity = await getStorageWriteCapacity({ session: baseSession, storageNodeId: "node-1", relativePath: "team-a/downloads" });
    expect(capacity).toEqual({ maxFileBytes: BigInt(60), remainingBytes: BigInt(30) });
    expect(largestAllowedWrite(capacity)).toBe(BigInt(30));

    // Over quota already: nothing more, never a negative number.
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([quotaGrant()]);
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValueOnce({ _sum: { size: BigInt(130) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);
    expect(largestAllowedWrite(await getStorageWriteCapacity({ session: baseSession, storageNodeId: "node-1", relativePath: "team-a" }))).toBe(BigInt(0));

    // No grants on the node, or an administrator: no limits.
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([]);
    expect(await getStorageWriteCapacity({ session: baseSession, storageNodeId: "node-1", relativePath: "x" })).toEqual({ maxFileBytes: null, remainingBytes: null });
    expect(await getStorageWriteCapacity({ session: { ...baseSession, roles: ["admin"] }, storageNodeId: "node-1", relativePath: "x" })).toEqual({ maxFileBytes: null, remainingBytes: null });
    expect(largestAllowedWrite({ maxFileBytes: null, remainingBytes: null })).toBeNull();
  });

  it("admits ordinary writes against the narrowest limit and every enclosing quota", async () => {
    const outer = quotaGrant({ id: "outer", pathPrefix: "team-a", quotaBytes: BigInt(100), maxFileBytes: null });
    const inner = quotaGrant({ id: "inner", pathPrefix: "team-a/shared", quotaBytes: null, maxFileBytes: BigInt(12) });
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValue([outer, inner]);
    const input = { session: baseSession, storageNodeId: "node-1", relativePath: "team-a/shared/file", operation: "write" as const };
    await expect(assertStorageAccess({ ...input, writeBytes: 13 })).resolves.toMatchObject({ allowed: false, reason: "file_too_large", matchedGrantId: "inner" });
    vi.mocked(prisma.fileEntry.aggregate).mockResolvedValue({ _sum: { size: BigInt(95) } } as Awaited<ReturnType<typeof prisma.fileEntry.aggregate>>);
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValue([inner, outer]);
    await expect(assertStorageAccess({ ...input, writeBytes: 6 })).resolves.toMatchObject({ allowed: false, reason: "quota_exceeded", matchedGrantId: "outer" });
  });

  it("computes per-entry capabilities from explicit storage grants", async () => {
    vi.mocked(prisma.userStorageAccess.findMany).mockResolvedValueOnce([
      {
        id: "grant-read-write",
        userId: "user-1",
        storageNodeId: "node-1",
        pathPrefix: "team-a",
        canRead: true,
        canWrite: true,
        canDelete: false,
        quotaBytes: null,
        maxFileBytes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: "grant-delete",
        userId: "user-1",
        storageNodeId: "node-1",
        pathPrefix: "team-a/archive",
        canRead: false,
        canWrite: false,
        canDelete: true,
        quotaBytes: null,
        maxFileBytes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await expect(getStorageAccessCapabilities({
      session: { ...baseSession, roles: ["operator"] },
      targets: [
        { storageNodeId: "node-1", relativePath: "team-a/report.txt" },
        { storageNodeId: "node-1", relativePath: "team-a/archive/old.zip" },
        { storageNodeId: "node-1", relativePath: "team-b/private.txt" },
      ],
    })).resolves.toEqual(new Map([
      ["node-1:team-a/report.txt", { canRead: true, canWrite: true, canDelete: false }],
      ["node-1:team-a/archive/old.zip", { canRead: true, canWrite: true, canDelete: false }],
      ["node-1:team-b/private.txt", { canRead: false, canWrite: false, canDelete: false }],
    ]));
  });

  it("parses nullable bigint inputs safely", () => {
    expect(parseNullableBigIntInput("1024")).toBe(BigInt(1024));
    expect(parseNullableBigIntInput(12.8)).toBe(BigInt(12));
    expect(parseNullableBigIntInput("")).toBeNull();
    expect(parseNullableBigIntInput("bad")).toBeNull();
  });
});

describe("storageAccessDeniedCopy", () => {
  // Regression: decisions carry stable codes, and every code (plus the
  // fallback for unknown/missing codes) must render localized copy — never
  // the raw code or English prose.
  it("maps every denial code to translated copy in both locales", async () => {
    const { storageAccessDeniedCopy } = await import("../access-denied");
    const { serviceTranslations } = await import("@/lib/i18n/service-translations");

    const cases: Array<[string, string]> = [
      ["no_permission", "backend.storageHardening.access.noPermission"],
      ["no_access", "backend.storageHardening.access.noAccess"],
      ["path_not_allowed", "backend.storageHardening.access.pathNotAllowed"],
      ["file_too_large", "backend.storageHardening.access.fileTooLarge"],
      ["quota_exceeded", "backend.storageHardening.access.quotaExceeded"],
    ];
    for (const [code, key] of cases) {
      for (const locale of ["zh", "en"] as const) {
        expect(serviceTranslations[locale][key]).toBeTruthy();
        expect(storageAccessDeniedCopy(code, locale)).toBe(
          serviceTranslations[locale][key],
        );
      }
    }
  });

  it("falls back to the generic copy for unknown or missing codes", async () => {
    const { storageAccessDeniedCopy } = await import("../access-denied");
    const { serviceTranslations } = await import("@/lib/i18n/service-translations");
    const fallback = serviceTranslations.zh["backend.storageHardening.access.noAccess"];
    expect(storageAccessDeniedCopy("no grant")).toBe(fallback);
    expect(storageAccessDeniedCopy(undefined)).toBe(fallback);
    expect(storageAccessDeniedCopy(null)).toBe(fallback);
  });

  it("answers in the request's language when the caller names none", async () => {
    // Most callers pass no locale. The helper then asked for "zh" outright, which beats the request locale: an
    // English interface got "没有此存储节点或路径的访问授权" for a refused upload, copy or editor save.
    const { storageAccessDeniedCopy } = await import("../access-denied");
    const { serviceTranslations } = await import("@/lib/i18n/service-translations");
    const { withApiCopyLocale } = await import("@/lib/i18n/api-copy");
    const key = "backend.storageHardening.access.quotaExceeded";
    expect(withApiCopyLocale("en", () => storageAccessDeniedCopy("quota_exceeded"))).toBe(serviceTranslations.en[key]);
    expect(withApiCopyLocale("zh", () => storageAccessDeniedCopy("quota_exceeded"))).toBe(serviceTranslations.zh[key]);
    // An explicit locale still wins over the request's.
    expect(withApiCopyLocale("en", () => storageAccessDeniedCopy("quota_exceeded", "zh"))).toBe(serviceTranslations.zh[key]);
  });
});
