// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";
import { enqueueQuickServiceJob } from "@/lib/quick-service/job-worker";
import { parseQuickServiceJobPayload } from "@/lib/quick-service/job-payload";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { isRecord } from "@/lib/type-guards";
import { cancelJob, enqueueJob, failJob, recoverStaleRunningJobs } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("one sealed field for the life of a job", () => {
  const owner: Parameters<typeof cancelJob>[1] = { userId: randomUUID(), currentTeamId: null, roles: ["admin"] };
  const slug = randomUUID();
  const template = { ...SERVICE_CATALOG[0]!, slug, envJson: { ARBITRARY: "private-env" }, initialPassword: "private-password" };
  const install = {
    action: "install" as const, slug, template,
    installNoticeCredentials: [{ label: "admin", value: "private-notice" }], installNoticeNotes: ["private-note"],
  };
  beforeAll(() => {
    assertDisposableTestDatabase();
    vi.stubEnv("ENCRYPTION_KEY", "install-test-key");
  });
  afterAll(() => { vi.unstubAllEnvs(); });

  it("queues no readable template or notice, opens them for the worker and forgets them on cancellation", async () => {
    const { job } = await enqueueQuickServiceJob({ title: slug, payload: install });
    expect(job.payload).toEqual({ action: "install", slug, secrets: expect.any(String) });
    expect(JSON.stringify(job.payload)).not.toContain("private-");
    expect(parseQuickServiceJobPayload(job.payload)).toMatchObject(install);
    expect((await enqueueQuickServiceJob({ title: slug, payload: install })).reused).toBe(true);
    await cancelJob(job.id, owner);
    const saved = await prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(saved.payload).toEqual({ action: "install", slug });
  });

  it.each(["FAILED", "COMPLETED", "CANCELLED"] as const)("drops only secrets in the %s statement, including bulk writes", async status => {
    const job = await enqueueJob({ type: "another.type", title: slug, payload: { public: 1, secrets: { key: "value" } } });
    if (!isRecord(job.payload) || typeof job.payload.secrets !== "string") throw new Error("missing envelope");
    expect(JSON.parse(decrypt(job.payload.secrets))).toEqual({ key: "value" });
    const [saved] = await prisma.job.updateManyAndReturn({ where: { id: job.id }, data: { status } });
    expect(saved?.payload).toEqual({ public: 1 });
    const late = await prisma.job.update({ where: { id: job.id }, data: { payload: { public: 2, secrets: "late" } } });
    expect(late.payload).toEqual({ public: 2 });
  });

  it("seals secrets supplied by a payload serializer", async () => {
    const payload = { toJSON: () => ({ public: 1, secrets: { private: "only-for-the-worker" } }) };
    const job = await enqueueJob({ type: "another.type", title: slug, payload });
    expect(job.payload).toEqual({ public: 1, secrets: expect.any(String) });
    expect(JSON.stringify(job.payload)).not.toContain("only-for-the-worker");
  });

  it("keeps the envelope across a retry and removes it on lease exhaustion", async () => {
    const job = await enqueueJob({ type: "another.type", title: slug, payload: { secrets: [1] }, maxAttempts: 2 });
    const where = { id: job.id };
    const running = { status: "RUNNING" as const, workerId: slug, attempts: 1, leaseExpiresAt: new Date(Date.now() + 60_000) };
    await prisma.job.update({ where, data: running });
    await failJob(job.id, slug, "retry", { attempts: 1 });
    expect(await prisma.job.findUniqueOrThrow({ where })).toMatchObject({ status: "PENDING", payload: job.payload });
    await prisma.job.update({ where, data: { ...running, attempts: 2, leaseExpiresAt: new Date(0) } });
    await recoverStaleRunningJobs({ staleBefore: new Date() });
    expect((await prisma.job.findUniqueOrThrow({ where })).payload).toEqual({});
  });

  it("runs and cancels an install queued before the upgrade", async () => {
    const job = await prisma.job.create({ data: { title: slug, type: "quick_service.lifecycle", payload: install } });
    expect(parseQuickServiceJobPayload(job.payload)).toMatchObject(install);
    await cancelJob(job.id, owner);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).payload).toEqual({ action: "install", slug });
  });

  it("forgets with the upgrade what an install had kept that ended before it", async () => {
    let id = "";
    await prisma.$executeRaw`ALTER TABLE jobs DISABLE TRIGGER forget_job_secrets`;
    try {
      ({ id } = await prisma.job.create({ data: { title: slug, type: "quick_service.lifecycle", status: "COMPLETED", payload: install } }));
    } finally {
      await prisma.$executeRaw`ALTER TABLE jobs ENABLE TRIGGER forget_job_secrets`;
    }
    const payload = async () => (await prisma.job.findUniqueOrThrow({ where: { id } })).payload;
    expect(await payload()).toMatchObject({ template: { envJson: { ARBITRARY: "private-env" } } });
    await applyMigrationSql("20261225160000_forget_secrets_of_ended_installs", { jobs: `"title" = '${slug}'` });
    expect(await payload()).toEqual({ action: "install", slug });
  });
});
