// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { getServerInventory, getServerOperationTargets } from "../inventory";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server inventory PostgreSQL", () => {
  const prefix = `inventory-${randomUUID()}`;
  const session = { userId: prefix, roles: ["viewer"] as ["viewer"], currentTeamId: prefix };
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "fixture-unused" } });
    await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
    await prisma.server.createMany({ data: Array.from({ length: 526 }, (_, i) => ({
      id: `${prefix}-${String(i).padStart(4, "0")}`, name: `${prefix}-${i}`, host: `192.0.2.${i % 255}`, port: 22,
      username: "fixture", connectionType: "PASSWORD" as const, password: "fixture-secret",
      origin: i === 0 ? "PLATFORM" as const : "CUSTOMER" as const, enabled: i % 2 === 0, managementMode: i % 2 === 0 ? "DIRECT" as const : "AGENT" as const,
      tags: i === 0 ? ["生产Production%_\\"] : [], teamId: i === 525 ? null : prefix,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    })) });
  }, 30_000);
  afterAll(async () => {
    await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });
  it("loads a page without queueing queries on one connection (pg's concurrent-query warning)", async () => {
    // Prisma loads an include's relations in parallel; inside the snapshot
    // transaction they queued on its single connection, and pg printed
    // "Calling client.query() when the client is already executing a query"
    // in production each time the servers page was first opened.
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.message);
    process.on("warning", onWarning);
    try {
      const result = await getServerInventory(session);
      expect(result.servers.length).toBeGreaterThan(0);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings.filter((message) => message.includes("already executing a query"))).toEqual([]);
  });

  it("paginates all 525 scoped nodes without omissions, duplicates or the old cap", async () => {
    const seen = new Set<string>();
    for (let page = 1; page <= 44; page++) {
      const result = await getServerInventory(session, { page });
      expect(result.stats).toMatchObject({ total: 525, matching: 525, online: 0, offline: 0, unmanageable: 0, unchecked: 263 });
      expect(result.servers.length).toBeLessThanOrEqual(12);
      for (const row of result.servers) { expect(seen.has(row.id)).toBe(false); seen.add(row.id); expect(JSON.stringify(row)).not.toContain("fixture-secret"); }
    }
    expect(seen.size).toBe(525);
    expect((await getServerInventory(session, { page: 900 })).query.page).toBe(44);
  }, 30_000);
  it("searches tags case-insensitively with literal wildcards before combined filtering", async () => {
    for (const query of ["PRODUCTION", "%_\\", "生产"]) {
      const result = await getServerInventory(session, { query, status: "enabled", mode: "DIRECT", page: 80 });
      expect(result.stats.matching).toBe(1);
      expect(result.servers[0]?.id).toBe(`${prefix}-0000`);
      expect(result.query.page).toBe(1);
    }
    expect((await getServerInventory(session, { query: "production", status: "disabled" })).stats.matching).toBe(0);
  });
  it("quarantines unassigned servers and only returns sanitized operation targets", async () => {
    expect((await getServerInventory({ ...session, currentTeamId: null })).stats.total).toBe(0);
    const targets = await getServerOperationTargets(session, "batch");
    expect(targets.total).toBe(262);
    expect(targets.rows.every(row => row.enabled)).toBe(true);
    expect(targets.rows).toHaveLength(24);
    expect(targets.rows.some((row) => row.id.endsWith("0525"))).toBe(false);
    expect(JSON.stringify(targets)).not.toContain("fixture-secret");
    expect((await getServerOperationTargets(session, "command")).total).toBe(263);
    const seen = new Set<string>();
    for (let page = 1; page <= 11; page++) {
      const result = await getServerOperationTargets(session, "batch", { page });
      for (const row of result.rows) { expect(seen.has(row.id)).toBe(false); seen.add(row.id); }
    }
    expect(seen.size).toBe(262);
    expect(seen.has(`${prefix}-0000`)).toBe(false);
    const filtered = await getServerOperationTargets(session, "command", { query: "%_\\", page: 900 });
    expect(filtered).toMatchObject({ total: 1, page: 1 });
    expect(filtered.rows[0]?.id).toBe(`${prefix}-0000`);
  });
  it("lists every profile for the pickers, not the newest 500", async () => {
    // Docker, tickets and schedules read this list; past 500 nodes the oldest
    // ones were silently missing (and filtering enabled ones came after the cut).
    const { listServerProfiles } = await import("@/lib/server/service-profiles");
    const all = await listServerProfiles(session);
    expect(new Set(all.map((server) => server.id)).size).toBe(525);
    const enabled = await listServerProfiles(session, { enabledOnly: true });
    expect(enabled).toHaveLength(263);
    expect(enabled.every((server) => server.enabled)).toBe(true);
  }, 30_000);
});
