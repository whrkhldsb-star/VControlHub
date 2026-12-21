// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { replacementJournal } from "../service-lifecycle-install";

const MIGRATION = "20261222030600_quick_service_replacements_without_previous_state";

/**
 * A replacement interrupted before 2026-12-03 journalled no previous state, and reconciling it never restarted the
 * original. The migration completes the journal with "stopped", which reconciles it the same way.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("quick-service replacements journalled without the previous state", () => {
  const instanceKey = "w5c-journal-" + randomUUID();
  const install = "00000000-0000-4000-8000-000000000003";
  const original = "c".repeat(64);
  // The statement runs over this suite's rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { quick_services: `"instanceKey" = '${instanceKey}'` });
  const errors = async () => (await prisma.quickService.findMany({ where: { instanceKey }, orderBy: { slug: "asc" } })).map(row => row.error);

  beforeAll(() => assertDisposableTestDatabase());
  afterAll(async () => {
    await prisma.quickService.deleteMany({ where: { instanceKey } });
    await prisma.$disconnect();
  });

  it("are completed with a stopped original, and other errors are left alone", async () => {
    const service = (slug: string, error: string | null) => ({ slug, instanceKey, name: slug, image: "w5c:latest", port: 0, status: "installing", error });
    await prisma.quickService.createMany({ data: [
      service("a-v1", `replacement:v1:preserving:${install}:${original}`),
      service("b-v2", `replacement:v2:accepted:${install}:${original}:running`),
      // Not a journal: a container name instead of an id, and an ordinary error.
      service("c-name", `replacement:v1:preserving:${install}:some-name`),
      service("d-error", "docker: image not found"),
    ] });

    await migrate();
    const migrated = await errors();
    expect(migrated).toEqual([
      `replacement:v2:preserving:${install}:${original}:stopped`,
      `replacement:v2:accepted:${install}:${original}:running`,
      `replacement:v1:preserving:${install}:some-name`,
      "docker: image not found",
    ]);
    expect(replacementJournal(migrated[0]!)).toEqual({ phase: "preserving", installId: install, previousId: original, previousState: "stopped" });
    await migrate();
    expect(await errors()).toEqual(migrated);
  });
});
