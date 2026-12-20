// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { EXPORT_SCHEMA_VERSION, exportFileSchema, type ExportFile } from "../config-schema";
import { executeImport } from "../import-executors";
import { createImportAdmin, importActor } from "./import-admin-fixture";

type Tables = ExportFile["tables"];
type SnippetRow = Tables["snippets"][number];

/**
 * An imported snippet lands with the owner its package names, on this instance's id for that customer, and an
 * existing snippet never changes owner. A package written before snippets had owner columns says it in the id.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the owner of an imported snippet (PostgreSQL)", () => {
  const run = `snip-owner-${randomUUID().slice(0, 8)}`;
  const id = (name: string) => `${run}-${name}`;
  const stamp = "2026-01-01T00:00:00.000Z";
  // The package's customer has this instance's slug under another id.
  const here = id("team-here");
  const source = id("team-source");
  const teams = [{ id: source, slug: here, name: here, description: null }];
  const idPrefix = (teamId: string) => `sn-team-${createHash("sha256").update(teamId).digest("hex")}-`;

  const snippet = (snippetId: string, owner: Pick<SnippetRow, "scope" | "teamId"> = {}): SnippetRow => ({
    id: snippetId, ...owner, title: snippetId, content: "package", description: null, language: "text", tags: [],
    isPrivate: false, createdBy: null, createdAt: stamp,
  });
  const importPackage = async (tables: Partial<Tables>, overwriteExisting = false) => executeImport(exportFileSchema.parse({
    schemaVersion: EXPORT_SCHEMA_VERSION, exportedAt: stamp, sourceDomain: "import.test",
    tables: {
      permissions: [], roles: [], rolePermissions: [], users: [], userRoles: [], sshKeys: [], servers: [], storageNodes: [],
      userStorageAccess: [], commandTemplates: [], quickServices: [], playbooks: [], alertRules: [], settings: [], aiProviders: [],
      announcements: [], snippets: [], ...tables,
    },
  }), { dryRun: false, overwriteExisting, importUsers: true, importSettings: false }, await importActor(id("admin")));
  const stored = async (snippetId: string) => {
    const row = await prisma.snippet.findUnique({ where: { id: snippetId }, select: { scope: true, teamId: true, content: true } });
    return row && [row.scope, row.teamId, row.content];
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await createImportAdmin(id("admin"));
    await prisma.team.create({ data: { id: here, slug: here, name: here } });
  });

  afterAll(async () => {
    await prisma.snippet.deleteMany({ where: { title: { contains: run } } });
    await prisma.user.deleteMany({ where: { id: id("admin") } });
    await prisma.team.deleteMany({ where: { id: here } });
    await prisma.$disconnect();
  });

  it("keeps the owner the package names, on this instance's customer, and leaves the id alone", async () => {
    // The last id starts like an older platform snippet's: with a scope in the row, the id says nothing.
    const rows = [
      snippet(id("customer"), { scope: "CUSTOMER", teamId: source }),
      snippet(id("platform"), { scope: "PLATFORM", teamId: null }),
      snippet(id("unscoped"), { scope: "UNSCOPED", teamId: null }),
      snippet(id("gone-customer"), { scope: "CUSTOMER", teamId: null }),
      snippet(`sn-platform-${run}`, { scope: "CUSTOMER", teamId: source }),
    ];
    expect(await importPackage({ teams, snippets: rows })).toMatchObject({ created: rows.length, errors: [] });
    expect(await stored(id("customer"))).toEqual(["CUSTOMER", here, "package"]);
    expect(await stored(id("platform"))).toEqual(["PLATFORM", null, "package"]);
    expect(await stored(id("unscoped"))).toEqual(["UNSCOPED", null, "package"]);
    expect(await stored(id("gone-customer"))).toEqual(["CUSTOMER", null, "package"]);
    expect(await stored(`sn-platform-${run}`)).toEqual(["CUSTOMER", here, "package"]);
  });

  it("reads the owner of an older package's snippets from their ids", async () => {
    const rows = [
      snippet(`sn-platform-${run}-old`),
      snippet(`${idPrefix(source)}${run}-old`),
      snippet(`${idPrefix(id("team-nowhere"))}${run}-old`),
      snippet(id("old-unscoped")),
    ];
    expect(await importPackage({ teams, snippets: rows })).toMatchObject({ created: rows.length, errors: [] });
    expect(await stored(`sn-platform-${run}-old`)).toEqual(["PLATFORM", null, "package"]);
    // As before the columns existed, the id follows the customer onto this instance's id.
    expect(await stored(`${idPrefix(source)}${run}-old`)).toBeNull();
    expect(await stored(`${idPrefix(here)}${run}-old`)).toEqual(["CUSTOMER", here, "package"]);
    expect(await stored(`${idPrefix(id("team-nowhere"))}${run}-old`)).toEqual(["CUSTOMER", null, "package"]);
    expect(await stored(id("old-unscoped"))).toEqual(["UNSCOPED", null, "package"]);
  });

  it("never gives an existing snippet another owner", async () => {
    await prisma.snippet.create({ data: { id: id("existing"), title: id("existing"), content: "here", scope: "CUSTOMER", teamId: here } });
    const claims = [{ scope: "PLATFORM", teamId: null }, { scope: "UNSCOPED", teamId: null }, {}] as const;
    for (const claim of claims) {
      expect(await importPackage({ snippets: [snippet(id("existing"), claim)] }, true)).toMatchObject({ updated: 1, errors: [] });
      expect(await stored(id("existing"))).toEqual(["CUSTOMER", here, "package"]);
    }
  });

  it("attaches a customer only to a customer's snippet", async () => {
    expect(await importPackage({ snippets: [snippet(id("mislabelled"), { scope: "PLATFORM", teamId: here })] })).toMatchObject({ created: 1 });
    expect(await stored(id("mislabelled"))).toEqual(["PLATFORM", null, "package"]);
  });

  it("refuses a package whose snippet names a customer that exists nowhere", async () => {
    const result = await importPackage({ snippets: [snippet(id("lost"), { scope: "CUSTOMER", teamId: id("team-nowhere") })] });
    // Refused with the other missing-customer references, before any table is written.
    expect(result).toMatchObject({ rolledBack: true, created: 0, failure: { stage: "teams" } });
    expect(await stored(id("lost"))).toBeNull();
  });
});
