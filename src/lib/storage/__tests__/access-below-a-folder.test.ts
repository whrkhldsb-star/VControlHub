import { describe, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { assertStorageAccess, getStorageAccessCapabilities, type StorageAccessOperation } from "../access-control";

const grants: unknown[] = [];
let windows = false;
vi.mock("@/lib/db", () => ({
  prisma: {
    userStorageAccess: { findMany: vi.fn(async () => grants) },
    storageNode: {
      findFirst: vi.fn(async () => ({ id: "node-1", driver: "SFTP", basePath: "/data", server: { operatingSystem: windows ? "WINDOWS" : "LINUX" } })),
      findMany: vi.fn(async () => [{ id: "node-1", driver: "SFTP", basePath: "/data", server: { operatingSystem: windows ? "WINDOWS" : "LINUX" } }]),
    },
  },
}));

/** A fixed sequence, so that every run checks the same cases. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const session = { userId: "user-1", username: "u", roles: [], permissions: ["storage:read", "storage:write", "storage:delete"], mustChangePassword: false, currentTeamId: null } satisfies SessionPayload;
const operations: StorageAccessOperation[] = ["read", "write", "delete"];
const flag = { read: "canRead", write: "canWrite", delete: "canDelete" } as const;

describe("access below a folder", () => {
  it("allows on everything below a folder what it allows on the folder, whatever the grants", async () => {
    const next = random(20261224);
    const pick = <T,>(values: readonly T[]) => values[Math.floor(next() * values.length)]!;
    const pathOf = (depth: number) => Array.from({ length: depth }, () => pick(["docs", "Docs", "a", "A", "b"])).join("/");
    let implied = 0;
    for (let round = 0; round < 1_500; round++) {
      windows = next() < 0.5;
      grants.splice(0, grants.length, ...Array.from({ length: 1 + Math.floor(next() * 4) }, (_, index) => ({
        id: `g${index}`, userId: "user-1", storageNodeId: "node-1", pathPrefix: pathOf(Math.floor(next() * 3)),
        canRead: next() < 0.5, canWrite: next() < 0.5, canDelete: next() < 0.5, quotaBytes: null, maxFileBytes: null,
      })));
      const folder = pathOf(1 + Math.floor(next() * 2));
      const below = `${folder}/${pathOf(1 + Math.floor(next() * 2))}`;
      const capabilities = await getStorageAccessCapabilities({ session, targets: [folder, below].map(relativePath => ({ storageNodeId: "node-1", relativePath })) });
      for (const operation of operations) {
        const decide = (relativePath: string) => assertStorageAccess({ session, storageNodeId: "node-1", relativePath, operation }).then(decision => decision.allowed);
        const onFolder = await decide(folder);
        const onFile = await decide(below);
        expect(capabilities.get(`node-1:${folder}`)?.[flag[operation]]).toBe(onFolder);
        expect(capabilities.get(`node-1:${below}`)?.[flag[operation]]).toBe(onFile);
        if (onFolder) {
          implied++;
          expect(onFile, `${operation} ${below} under ${JSON.stringify(grants)}`).toBe(true);
        }
      }
    }
    // The cases must reach the rule, not only folders nobody may use.
    expect(implied).toBeGreaterThan(500);
  });

  it("keeps malformed grants restrictive and combines equivalent Windows prefixes", async () => {
    windows = true;
    const grant = { storageNodeId: "node-1", canRead: true, canWrite: false, canDelete: false };
    const targets = ["", "docs", "DOCS/a", "docs-other"].map(relativePath => ({ storageNodeId: "node-1", relativePath }));
    grants.splice(0, grants.length, { ...grant, pathPrefix: "docs " });
    const invalid = await getStorageAccessCapabilities({ session, targets });
    expect([...invalid.values()].some(cap => cap.canRead)).toBe(false);
    grants.push({ ...grant, pathPrefix: "Docs/" }, { ...grant, pathPrefix: "docs", canRead: false, canWrite: true });
    const caps = await getStorageAccessCapabilities({ session, targets });
    expect([...caps.values()].map(cap => [cap.canRead, cap.canWrite])).toEqual([
      [false, false], [true, true], [true, true], [false, false],
    ]);
  });

  it("still refuses a path below that is refused on its own", async () => {
    windows = false;
    grants.splice(0, grants.length, { id: "g", userId: "user-1", storageNodeId: "node-1", pathPrefix: "docs", canRead: true, canWrite: true, canDelete: true, quotaBytes: null, maxFileBytes: null });
    await expect(assertStorageAccess({ session, storageNodeId: "node-1", relativePath: "docs", operation: "read" })).resolves.toMatchObject({ allowed: true });
    for (const below of ["docs/padded /a.txt", `docs/${"x".repeat(250)}/${"y".repeat(250)}/${"z".repeat(250)}/${"w".repeat(250)}/${"v".repeat(250)}/${"u".repeat(250)}/${"t".repeat(250)}/${"s".repeat(250)}`]) {
      await expect(assertStorageAccess({ session, storageNodeId: "node-1", relativePath: below, operation: "read" })).resolves.toMatchObject({ allowed: false });
    }
  });
});
