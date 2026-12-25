// @vitest-environment node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "@/lib/ai/service-crud";
import { createTwoFactorRecoveryCodes, findMatchingTwoFactorRecoveryCode } from "@/lib/auth/two-factor-recovery";
import { sealTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { createCloudBillingAccount } from "@/lib/cost/cloud-billing/service";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { createItsmConnection } from "@/lib/itsm/service";
import { enqueueJob } from "@/lib/job/service";
import { issueInstallReveal } from "@/lib/quick-service/install-reveal";
import { toStoredValue } from "@/lib/settings/service";
import { encryptServerPassword, encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";
import { encryptWebdavConfig } from "@/lib/storage/node-config";
import { encryptWebDavConfig } from "@/lib/storage/webdav-credentials";
import { encodeSyncRun } from "@/lib/sync/run-receipt";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { rotateStoredSecrets, type SqlClient } from "../lib/stored-secrets";

const oldKey = "previous-installation-key";
const newKey = "current-installation-key";
const client = new Client({ connectionString: process.env.DATABASE_URL });
const rotate = (db: SqlClient = client) => rotateStoredSecrets(db, () => {});

function startRotation() {
  vi.stubEnv("ENCRYPTION_KEY", newKey);
  vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", oldKey);
}

/** Discover the envelopes independently of the release inventory, including those nested in another seal. */
async function storedEnvelopes() {
  const { rows } = await client.query<{ name: string }>(
    `SELECT DISTINCT table_name AS name FROM information_schema.columns
     WHERE table_schema = current_schema() AND data_type IN ('text', 'jsonb', 'json', 'character varying') ORDER BY name`,
  );
  const found: string[] = [];
  const pattern = /(?:[A-Za-z0-9+/]{22}==:){3}[A-Za-z0-9+/]*={0,2}/g;
  for (const { name } of rows) {
    const table = name.replaceAll('"', '""');
    const data = await client.query<{ cells: Record<string, unknown> }>(`SELECT to_jsonb(t) AS cells FROM "${table}" t`);
    for (const { cells } of data.rows) {
      for (const [column, value] of Object.entries(cells)) {
        const field = JSON.stringify(value);
        if (field.match(pattern)) found.push(`${name}.${column} ${field}`);
      }
    }
  }
  function opened(value: string): string {
    return value.replace(pattern, ciphertext => opened(decrypt(ciphertext)));
  }
  return { sealed: found.sort(), opened: found.map(opened).sort() };
}

async function writeSecrets() {
  const id = randomUUID();
  const recovery = createTwoFactorRecoveryCodes(2);
  await prisma.user.create({ data: {
    id, username: id, passwordHash: "hash", twoFactorSecret: sealTwoFactorSecret("GEZDGNBVGY3TQOJQ"),
    twoFactorRecoveryCodes: ["older-session-digest", ...recovery.hashes],
  } });
  const password = encryptServerPassword("server-password");
  const sshKey = { privateKey: encryptSshPrivateKey("private-key"), passphrase: encrypt("key-passphrase") };
  await prisma.sshKey.create({ data: { id, name: id, fingerprint: id, publicKey: "public", ...sshKey } });
  const server = { name: id, host: "192.0.2.10", username: "root" };
  await prisma.server.createMany({ data: [
    { id, ...server, password },
    { id: id + "-rdp", ...server, host: "192.0.2.11", operatingSystem: "WINDOWS", rdpPassword: encrypt("rdp-password") },
  ] });
  await createProvider({ name: id, apiKey: "provider-key", createdBy: id });
  await createCloudBillingAccount({ name: id, provider: "aws", enabled: false });
  await createItsmConnection({ name: id, provider: "slack", direction: "inbound", credentials: { signingSecret: "connection-secret" } });
  await prisma.setting.create({ data: { key: "smtp.pass", value: toStoredValue("smtp.pass", "mail-password") } });
  await issueInstallReveal({ userId: id, teamId: null, serverId: null, slug: id }, id,
    { credentials: [{ label: "initial", value: "notice-password" }], accessUrl: null, notes: [] });
  await enqueueJob({ type: "example", title: id, payload: { target: id, secrets: { token: "job-token" } } });
  const node = { name: id, driver: "WEBDAV" as const, basePath: "/" };
  const url = "https://dav.example.org/files";
  await prisma.storageNode.createMany({ data: [
    { ...node, webdavConfigEncrypted: encryptWebdavConfig({ url, authType: "basic", username: "test", password: "node-password" }) },
    { ...node, name: id + "-token", webdavConfigEncrypted: encryptWebDavConfig({ endpoint: url, authType: "bearer", token: "node-token" }) },
  ] });
  const scope = { sourceServerId: id, targetServerId: id + "-rdp", sourcePath: "/a", targetPath: "/b" };
  const cleanup = [{ ...server, id, sshKey, password, connectionType: "SSH_KEY", sshKeyId: id,
    operatingSystem: "LINUX", managementMode: "DIRECT", port: 22, hostKeySha256: null }];
  await prisma.syncJob.create({ data: { name: id, ...scope, syncLogs: {
    create: { status: "RUNNING", errorMessage: encodeSyncRun({ scope, cleanup }) },
  } } });
  return { id, recovery };
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("replacing the installation key", () => {
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await client.connect();
    const schema = parseDatabaseSchema(process.env.DATABASE_URL!);
    await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
  });
  afterAll(async () => { await client.end(); });
  beforeEach(() => {
    vi.stubEnv("ENCRYPTION_KEY", oldKey);
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("checks all stores before writing, resumes a partial batch and leaves every envelope readable with only the new key", async () => {
    const { id, recovery } = await writeSecrets();
    startRotation();
    const before = await storedEnvelopes();
    expect(before.sealed.length).toBeGreaterThanOrEqual(15);
    vi.stubEnv("ENCRYPTION_KEY", "other-key");
    const unreadable = encrypt("");
    const damaged = await prisma.job.create({ data: { type: "example", title: id, payload: { secrets: unreadable } } });
    startRotation();
    const failure = await rotate().then(() => "", (error: Error) => error.message);
    expect(failure).toContain(`jobs.payload id=${damaged.id}`);
    expect(failure).not.toContain(unreadable);
    await prisma.job.update({ where: { id: damaged.id }, data: { status: "CANCELLED" } });
    expect((await storedEnvelopes()).sealed).toEqual(before.sealed);

    const interrupted: SqlClient = {
      query: (async (sql: string, params: unknown[]) => {
        const result = await client.query(sql, params);
        if (sql.startsWith("UPDATE")) throw new Error("interrupted after commit");
        return result;
      }) as SqlClient["query"],
    };
    await expect(rotate(interrupted)).rejects.toThrow("interrupted after commit");
    expect((await storedEnvelopes()).sealed).not.toEqual(before.sealed);
    const run = spawnSync(process.execPath, ["scripts/release-migrate.mjs", "--rotate-encryption-key"], {
      encoding: "utf8", timeout: 120_000, env: process.env,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS");
    for (const secret of [oldKey, newKey, "server-password", "private-key", "job-token"]) expect(run.stdout + run.stderr).not.toContain(secret);

    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
    const after = await storedEnvelopes();
    expect(after.opened).toEqual(before.opened);
    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    expect(findMatchingTwoFactorRecoveryCode(recovery.codes[0]!, user.twoFactorRecoveryCodes)).toMatch(/^v2:/);
    startRotation();
    const log = vi.fn();
    await rotateStoredSecrets(client, log);
    expect(log).toHaveBeenCalledExactlyOnceWith("0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS");
    expect((await storedEnvelopes()).sealed).toEqual(after.sealed);
  }, 180_000);

  it("never restores a consumed code or a cancelled job, and finds old values inserted during the sweep", async () => {
    const id = randomUUID();
    const [first, second] = createTwoFactorRecoveryCodes(2).hashes;
    const late = encrypt("late");
    await prisma.user.create({ data: { id, username: id, passwordHash: "hash", twoFactorRecoveryCodes: [first!, second!] } });
    const job = await enqueueJob({ type: "other", title: id, payload: { secrets: { key: id } } });
    startRotation();
    let raced = false;
    const racing: SqlClient = {
      query: (async (sql: string, params: unknown[]) => {
        if (!raced && sql.startsWith("UPDATE")) {
          raced = true;
          await prisma.user.update({ where: { id }, data: { twoFactorRecoveryCodes: [second!] } });
          await prisma.job.update({ where: { id: job.id }, data: { status: "CANCELLED" } });
          await prisma.setting.create({ data: { key: id + ".secret", value: late } });
        }
        return client.query(sql, params);
      }) as SqlClient["query"],
    };
    await rotate(racing);
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).twoFactorRecoveryCodes).toHaveLength(1);
    expect((await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).payload).toEqual({});
    expect(decrypt((await prisma.setting.findUniqueOrThrow({ where: { key: id + ".secret" } })).value)).toBe("late");
  });

  it("requires both keys and refuses to rotate to the same key", async () => {
    await expect(rotate()).rejects.toThrow("distinct");
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", oldKey);
    await expect(rotate()).rejects.toThrow("distinct");
  });
});
