// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261222010900_ai_provider_model_lists_before_the_id_rule";

const { fetchModels } = vi.hoisted(() => ({ fetchModels: vi.fn() }));
vi.mock("../provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider-http")>()),
  fetchProviderModels: fetchModels,
}));
const { fetchModelsFromProvider } = await import("../service-runtime");
const { storedProviderModelList } = await import("../schema");

/**
 * Lists saved before the id rule may hold entries it rejects; the hub skipped them on every read. The migration
 * stores what that reading gave, so a failed discovery offers the saved list as it is stored.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("provider model lists saved before the id rule (PostgreSQL)", () => {
  const prefix = "w5a-models-" + randomUUID();
  const migrate = () => applyMigrationSql(MIGRATION, { ai_providers: `"createdBy" = '${prefix}'` });
  const provider = (suffix: string, availableModels: string) => prisma.aiProvider.create({ data: {
    id: prefix + suffix, name: prefix + suffix, baseUrl: "http://models.test/v1", apiKey: "not-a-key", defaultModel: "fallback-model",
    availableModels, createdBy: prefix,
  } });
  const stored = async (suffix: string) => (await prisma.aiProvider.findUniqueOrThrow({ where: { id: prefix + suffix } })).availableModels;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
  });
  afterAll(async () => {
    await prisma.aiProvider.deleteMany({ where: { createdBy: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("keeps each list's valid ids, trimmed and once each, and a failed discovery offers exactly those", async () => {
    const valid = '["gpt-4o", "gpt-4o-mini"]';
    await provider("-old", JSON.stringify([" gpt-4o ", "gpt-4o", "", 7, "x".repeat(257), "　claude-opus　", "😀".repeat(129), { id: "o1" }]));
    await provider("-text", "gpt-4o, gpt-4o-mini");
    await provider("-valid", valid);

    await migrate();

    expect(await stored("-old")).toBe('["gpt-4o","claude-opus"]');
    expect(await stored("-text")).toBe("[]");
    // A list that already holds only valid ids keeps its text.
    expect(await stored("-valid")).toBe(valid);
    fetchModels.mockRejectedValue(new Error("provider unreachable"));
    expect((await fetchModelsFromProvider(prefix + "-old", prefix)).models.map((model) => model.id)).toEqual(["gpt-4o", "claude-opus"]);
    expect((await fetchModelsFromProvider(prefix + "-text", prefix)).models.map((model) => model.id)).toEqual(["fallback-model"]);
    // The import boundary stores a package's list the same way.
    expect(storedProviderModelList(JSON.stringify([" gpt-4o ", "gpt-4o", "", 7, "x".repeat(257)]))).toBe('["gpt-4o"]');

    await migrate();
    expect([await stored("-old"), await stored("-text"), await stored("-valid")]).toEqual(['["gpt-4o","claude-opus"]', "[]", valid]);
  });
});
