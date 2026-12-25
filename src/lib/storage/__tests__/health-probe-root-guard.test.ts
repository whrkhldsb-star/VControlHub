import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
      shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
      fileEntry: { findMany: fn() },
      ticket: { findFirst: fn() },
      server: { findMany: fn() },
      commandRequest: { findMany: fn() },
      backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
      user: { count: fn(), findMany: fn() },
      job: { count: fn() },
      notification: { deleteMany: fn() },
      storageNode: { findMany: fn() },
      userStorageAccess: { findMany: fn() },
      deploymentRollbackRun: { findMany: fn() },
    },
    audit: vi.fn(),
    guard: { session: null as unknown },
  };
});
const { storageRootMatch } = await import("@/lib/storage/node-root");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S3-7: a health probe and an edit of the node do not collide", () => {
  it("guards the probe result by the node's root, not by updatedAt", () => {
    const root = { basePath: "/srv", driver: "LOCAL", host: null, port: null, username: null, serverId: null, webdavConfigEncrypted: null } as const;
    expect(storageRootMatch({ ...root, name: "renamed", updatedAt: new Date() } as never)).toEqual(root);
    const service = text("src/lib/storage/node-health.ts");
    expect(service).toContain("where: { id: storageNodeId, ...storageRootMatch(node), ...(session ? activeCustomerTeamWhere(session) : {}) },");
    expect(service).not.toContain("where: { id: storageNodeId, updatedAt: node.updatedAt");
  });
});
