// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_SECRET_KEY_SETTING as secretKey, TURNSTILE_SITE_KEY_SETTING as siteKey } from "@/lib/auth/turnstile-preflight";
import { closeAdvisoryLockPoolForTests, lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { lockSettingBindings } from "@/lib/settings/bindings";
import { getSetting, setManySettings } from "@/lib/settings/service";
import { exportFileSchema } from "../config-schema";
import { executeImport } from "../import-executors";
import { createImportAdmin, importActor } from "./import-admin-fixture";

const providerKey = "ai.ops.provider";
const where = { key: { in: [siteKey, secretKey, providerKey] } };
const options = { dryRun: false, importUsers: false, overwriteExisting: true, importSettings: true };

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Turnstile preflight during concurrent settings writes", () => {
  const admin = `turnstile-${randomUUID()}`;
  const originalSettings = () => prisma.setting.findMany({ where });
  let original: Awaited<ReturnType<typeof originalSettings>> | undefined;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/test|_ci|audit/.test(url.pathname)) {
      throw new Error("Disposable local test database required");
    }
    original = await originalSettings();
    await createImportAdmin(admin);
  });
  beforeEach(async () => {
    await prisma.setting.deleteMany({ where });
    await prisma.setting.create({ data: { key: secretKey, value: encrypt("initial") } });
  });
  afterAll(async () => {
    if (original) {
      await prisma.setting.deleteMany({ where });
      if (original.length) await prisma.setting.createMany({ data: original });
      await prisma.user.deleteMany({ where: { id: admin } });
    }
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  for (const path of ["settings", "import"] as const) {
    it.each(["valid", "invalid"])(`${path} releases both locks before checking a %s replacement`, async (replacement) => {
      const completed: Array<{ secret: string | null; token: string | null }> = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        const body = init.body as URLSearchParams;
        const secret = body.get("secret");
        // Another connection must be able to take both locks during each HTTP
        // call. Rotate the stored secret while the first verdict is pending.
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
          await lockForTransaction(tx, "ai-ops-settings", "global");
          await lockSettingBindings(tx);
          if (secret === "initial") {
            await tx.setting.update({ where: { key: secretKey }, data: { value: encrypt(replacement) } });
          }
        });
        // The secret checker tolerates network errors. Record successful lock
        // acquisitions here and assert them outside its catch block.
        completed.push({ secret, token: body.get("response") });
        return Response.json({ success: false, "error-codes": [secret === "invalid" ? "invalid-input-secret" : "invalid-input-response"] });
      }));

      const entries = [{ key: siteKey, value: "activate" }, { key: providerKey, value: "new-provider" }];
      const accepted = replacement === "valid";
      if (path === "settings") {
        const save = setManySettings(entries, admin);
        if (accepted) await save;
        else await expect(save).rejects.toBeInstanceOf(ValidationError);
      } else {
        const file = exportFileSchema.parse({
          schemaVersion: 1, sourceDomain: "fixture", exportedAt: new Date().toISOString(), exportMode: "standard",
          tables: { ...Object.fromEntries(Object.keys(exportFileSchema.shape.tables.shape).map((key) => [key, []])), settings: entries },
        });
        const result = await executeImport(file, options, await importActor(admin));
        expect(result).toMatchObject(accepted
          ? { created: 2, updated: 0, skipped: 0, errors: [] }
          : { created: 0, updated: 0, rolledBack: true, errors: ["IMPORT_FAILED.settings"] });
      }
      expect(completed).toEqual([
        { secret: "initial", token: "vcontrolhub-secret-check" },
        { secret: replacement, token: "vcontrolhub-secret-check" },
      ]);
      expect(await getSetting(secretKey)).toBe(replacement);
      expect(await getSetting(siteKey)).toBe(accepted ? "activate" : "");
      expect(await getSetting(providerKey)).toBe(accepted ? "new-provider" : "");
    });
  }
});
