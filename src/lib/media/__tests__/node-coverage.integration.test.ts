// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { listStorageNodes } from "@/lib/storage/service-nodes";
import { indexMediaSourceFolders } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("source-node coverage beyond one page", () => {
  const team = randomUUID(), session = { userId: team, roles: ["admin" as const], currentTeamId: team };
  const id = (i: number) => `${team}-${String(i).padStart(3, "0")}`;
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "node-page-"));
    await mkdir(join(root, "empty")); await mkdir(join(root, "last"));
    await writeFile(join(root, "last", "marker.jpg"), "last authorized node");
    await prisma.team.create({ data: { id: team, name: team, slug: team } });
    await prisma.storageNode.createMany({ data: Array.from({ length: 501 }, (_, i) => ({ id: id(i), teamId: team, name: "tied",
      driver: "LOCAL", createdAt: new Date("2020-01-01"), basePath: join(root, i === 500 ? "last" : "empty") })) });
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { teamId: team } }); await prisma.team.deleteMany({ where: { id: team } });
    if (root) await rm(root, { recursive: true, force: true });
  });
  it("includes all 501 visible nodes in the detailed browser listing", async () => {
    const nodes = await listStorageNodes(session);
    expect(nodes).toHaveLength(501);
    expect(new Set(nodes.map(node => node.id)).size).toBe(501);
  });
  it("indexes the 501st node under one budget and finds it directly or by continuation", async () => {
    const [first, last, partial] = await Promise.all([
      listStorageNodes(session, "read", { compact: true }), listStorageNodes(session, "read", { compact: true, id: id(500) }),
      indexMediaSourceFolders(session, { maxDirectories: 1, maxDurationMs: 30_000 }),
    ]);
    expect(partial).toMatchObject({ partial: true, reasons: ["directoryLimit"], nodes: 1 });
    expect(first).toHaveLength(500);
    const rest = await listStorageNodes(session, "read", { compact: true, after: first.at(-1)!.id });
    expect([...first, ...rest].map(n => n.id)).toEqual(Array.from({ length: 501 }, (_, i) => id(i)));
    expect(last).toEqual(rest);
    const walked = await indexMediaSourceFolders(session, { maxDirectories: 510, maxDurationMs: 115_000 });
    expect(walked).toMatchObject({ nodes: 501, directories: 501, partial: false, errorCount: 0 });
    expect(await prisma.fileEntry.count({ where: { storageNodeId: id(500), relativePath: "marker.jpg" } })).toBe(1);
  }, 120_000);
});
