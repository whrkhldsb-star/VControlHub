// @vitest-environment node
import { createCipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { Client } from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { decryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { safeDecryptApiKey } from "@/lib/ai/service-crud";
import { openTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { openSettingSecret } from "@/lib/settings/secrets";
import { decryptServerPassword, decryptSshKeyPassphrase, decryptSshPrivateKey, encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { encryptWebDavConfig } from "@/lib/storage/webdav-credentials";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { sealStoredSecrets, type SqlClient } from "../lib/stored-secrets";

const KEY = "release-step-installation-key";
const TABLES = ["servers", "SshKey", "User", "ai_providers", "cloud_billing_accounts", "itsm_connections", "settings", "StorageNode"] as const;

/** "iv:tag:data" with the fixed salt, as releases before the salted envelope sealed a value. */
function legacySeal(plaintext: string, passphrase = KEY) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, "salt-vps-platform", 32), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

/**
 * A connection that sees only the rows whose id (settings: key) starts with `prefix`: each table is replaced by a view
 * of them on the search path, so the step converts this suite's rows only while other suites share the database.
 */
async function scopedClient(prefix: string) {
  const schema = parseDatabaseSchema(process.env.DATABASE_URL!);
  const views = `sealing_scope_${randomUUID().replaceAll("-", "")}`;
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(`CREATE SCHEMA ${views}`);
  for (const table of TABLES) {
    const id = table === "settings" ? "key" : "id";
    await client.query(`CREATE VIEW ${views}."${table}" AS SELECT * FROM "${schema}"."${table}" WHERE "${id}" LIKE '${prefix}%'`);
  }
  await client.query(`SET search_path TO ${views}, "${schema}"`);
  return { client, drop: async () => { await client.query(`DROP SCHEMA ${views} CASCADE`); await client.end(); } };
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the release step that seals stored secrets", () => {
  const prefix = `sealing-${randomUUID().slice(0, 8)}-`;
  const id = (name: string) => prefix + name;
  let scope: Awaited<ReturnType<typeof scopedClient>>;
  let lines: string[];
  const run = (db: SqlClient = scope.client, env: Readonly<Record<string, string | undefined>> = process.env) => sealStoredSecrets(db, line => lines.push(line), env);

  beforeAll(() => assertDisposableTestDatabase());
  beforeEach(async () => {
    vi.stubEnv("ENCRYPTION_KEY", KEY);
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS", undefined);
    lines = [];
    scope = await scopedClient(prefix);
  });
  afterEach(async () => {
    await scope.drop();
    vi.unstubAllEnvs();
    await prisma.itsmConnection.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.cloudBillingAccount.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.aiProvider.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.sshKey.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.setting.deleteMany({ where: { key: { startsWith: prefix } } });
    await prisma.storageNode.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.user.deleteMany({ where: { id: { startsWith: prefix } } });
  });

  async function seedEveryOldShape() {
    const owner = id("owner");
    await prisma.user.createMany({ data: [
      { id: owner, username: owner, passwordHash: "hash" },
      { id: id("user-plain"), username: id("user-plain"), passwordHash: "hash", twoFactorSecret: "JBSWY3DPEHPK3PXP" },
      { id: id("user-legacy"), username: id("user-legacy"), passwordHash: "hash", twoFactorSecret: legacySeal("KRSXG5CTMVRXEZLU") },
    ] });
    const keptSeed = encrypt("GEZDGNBVGY3TQOJQ");
    await prisma.user.create({ data: { id: id("user-sealed"), username: id("user-sealed"), passwordHash: "hash", twoFactorSecret: keptSeed } });
    const keptPassword = encryptServerPassword("kept-password");
    await prisma.server.createMany({ data: [
      { id: id("srv-plain"), name: id("srv-plain"), host: "192.0.2.10", username: "root", password: "plain-password" },
      { id: id("srv-prefixed-legacy"), name: id("srv-prefixed-legacy"), host: "192.0.2.11", username: "root", password: `enc:v1:${legacySeal("prefixed-legacy")}` },
      { id: id("srv-bare-legacy"), name: id("srv-bare-legacy"), host: "192.0.2.12", username: "root", password: legacySeal("bare-legacy") },
      { id: id("srv-sealed"), name: id("srv-sealed"), host: "192.0.2.13", username: "root", password: keptPassword },
      { id: id("srv-windows"), name: id("srv-windows"), host: "192.0.2.14", username: "Administrator", operatingSystem: "WINDOWS", rdpPassword: "plain-rdp" },
    ] });
    await prisma.sshKey.createMany({ data: [
      { id: id("key-plain"), name: id("key-plain"), fingerprint: id("fp-plain"), publicKey: "ssh-ed25519 AAAA", privateKey: "-----BEGIN PLAIN KEY-----", passphrase: "plain-passphrase" },
      { id: id("key-legacy"), name: id("key-legacy"), fingerprint: id("fp-legacy"), publicKey: "ssh-ed25519 AAAA", privateKey: legacySeal("-----BEGIN LEGACY KEY-----"), passphrase: legacySeal("legacy-passphrase") },
    ] });
    await prisma.aiProvider.createMany({ data: [
      { id: id("ai-plain"), name: "plain", apiKey: "sk-plain", createdBy: owner },
      { id: id("ai-legacy"), name: "legacy", apiKey: legacySeal("sk-legacy"), createdBy: owner },
      { id: id("ai-keyless"), name: "keyless", apiKey: "", createdBy: owner },
    ] });
    await prisma.cloudBillingAccount.create({ data: { id: id("bill"), name: id("bill"), provider: "aws", credentialsEnc: JSON.stringify({ accessKeyId: "AK", secretAccessKey: "plain-billing" }) } });
    await prisma.itsmConnection.createMany({ data: [
      // URL and private headers still in config, plain JSON credentials.
      { id: id("itsm-config"), name: "config", provider: "generic_webhook", credentialsEnc: JSON.stringify({ webhookSecret: "plain-itsm" }),
        config: { webhookUrl: "https://hooks.example.com/config", headers: { Authorization: "Bearer config-token", "X-Team": "support" }, createOnInbound: true } },
      // A URL the sealed credentials already hold wins over the stale one in config.
      { id: id("itsm-stale"), name: "stale", provider: "generic_webhook", credentialsEnc: encrypt(JSON.stringify({ webhookUrl: "https://hooks.example.net/sealed" })),
        config: { webhookUrl: "https://hooks.example.com/stale" } },
      { id: id("itsm-plain"), name: "plain", provider: "slack", credentialsEnc: JSON.stringify({ signingSecret: "plain-signing" }), config: {} },
    ] });
    await prisma.setting.createMany({ data: [
      { key: id("smtp.pass"), value: "plain-setting" },
      { key: id("telegram.bot-token"), value: legacySeal("123:legacy-token") },
      { key: id("offsite.secretKey"), value: encrypt("") },
      { key: id("security.secret"), value: legacySeal("") },
      { key: id("not.a-credential"), value: "plain-public-value" },
    ] });
    return { keptSeed, keptPassword };
  }

  async function snapshot() {
    const where = { id: { startsWith: prefix } };
    return {
      users: await prisma.user.findMany({ where, select: { id: true, twoFactorSecret: true }, orderBy: { id: "asc" } }),
      nodes: await prisma.storageNode.findMany({ where, select: { id: true, webdavConfigEncrypted: true }, orderBy: { id: "asc" } }),
      servers: await prisma.server.findMany({ where, select: { id: true, password: true, rdpPassword: true }, orderBy: { id: "asc" } }),
      keys: await prisma.sshKey.findMany({ where, select: { id: true, privateKey: true, passphrase: true }, orderBy: { id: "asc" } }),
      providers: await prisma.aiProvider.findMany({ where, select: { id: true, apiKey: true }, orderBy: { id: "asc" } }),
      billing: await prisma.cloudBillingAccount.findMany({ where, select: { id: true, credentialsEnc: true }, orderBy: { id: "asc" } }),
      itsm: await prisma.itsmConnection.findMany({ where, select: { id: true, credentialsEnc: true, config: true }, orderBy: { id: "asc" } }),
      settings: await prisma.setting.findMany({ where: { key: { startsWith: prefix } }, select: { key: true, value: true }, orderBy: { key: "asc" } }),
    };
  }

  it("seals every old shape once, so the strict readers open them, and a second run changes nothing", async () => {
    const { keptSeed, keptPassword } = await seedEveryOldShape();

    const summary = await run();

    const after = await snapshot();
    const user = (name: string) => after.users.find(row => row.id === id(name))!.twoFactorSecret!;
    expect(openTwoFactorSecret(user("user-plain"))).toBe("JBSWY3DPEHPK3PXP");
    expect(openTwoFactorSecret(user("user-legacy"))).toBe("KRSXG5CTMVRXEZLU");
    expect(user("user-sealed")).toBe(keptSeed);
    const server = (name: string) => after.servers.find(row => row.id === id(name))!;
    expect(decryptServerPassword(server("srv-plain").password!)).toBe("plain-password");
    expect(decryptServerPassword(server("srv-prefixed-legacy").password!)).toBe("prefixed-legacy");
    expect(decryptServerPassword(server("srv-bare-legacy").password!)).toBe("bare-legacy");
    expect(server("srv-plain").password).toMatch(/^enc:v1:/);
    expect(server("srv-sealed").password).toBe(keptPassword);
    expect(decrypt(server("srv-windows").rdpPassword!)).toBe("plain-rdp");
    const key = (name: string) => after.keys.find(row => row.id === id(name))!;
    expect(decryptSshPrivateKey(key("key-plain").privateKey!)).toBe("-----BEGIN PLAIN KEY-----");
    expect(decryptSshKeyPassphrase(key("key-plain").passphrase)).toBe("plain-passphrase");
    expect(decryptSshPrivateKey(key("key-legacy").privateKey!)).toBe("-----BEGIN LEGACY KEY-----");
    expect(decryptSshKeyPassphrase(key("key-legacy").passphrase)).toBe("legacy-passphrase");
    const provider = (name: string) => after.providers.find(row => row.id === id(name))!.apiKey;
    expect(safeDecryptApiKey(provider("ai-plain"))).toBe("sk-plain");
    expect(safeDecryptApiKey(provider("ai-legacy"))).toBe("sk-legacy");
    expect(provider("ai-keyless")).toBe("");
    expect(decryptJsonCredentials(after.billing[0]!.credentialsEnc, "corrupt")).toEqual({ accessKeyId: "AK", secretAccessKey: "plain-billing" });
    const itsm = (name: string) => after.itsm.find(row => row.id === id(name))!;
    expect(itsm("itsm-config").config).toEqual({
      headers: { "X-Team": "support" }, createOnInbound: true, webhookConfigured: true, webhookHost: "hooks.example.com", secretHeaderNames: ["Authorization"],
    });
    expect(decryptJsonCredentials(itsm("itsm-config").credentialsEnc, "corrupt")).toEqual({
      webhookSecret: "plain-itsm", webhookUrl: "https://hooks.example.com/config", secretHeaders: { Authorization: "Bearer config-token" },
    });
    expect(itsm("itsm-stale").config).toEqual({ webhookConfigured: true, webhookHost: "hooks.example.net" });
    expect(decryptJsonCredentials(itsm("itsm-stale").credentialsEnc, "corrupt")).toEqual({ webhookUrl: "https://hooks.example.net/sealed" });
    expect(decryptJsonCredentials(itsm("itsm-plain").credentialsEnc, "corrupt")).toEqual({ signingSecret: "plain-signing" });
    const setting = (name: string) => after.settings.find(row => row.key === id(name))!.value;
    expect(openSettingSecret("smtp.pass", setting("smtp.pass"))).toBe("plain-setting");
    expect(openSettingSecret("telegram.bot-token", setting("telegram.bot-token"))).toBe("123:legacy-token");
    expect(setting("offsite.secretKey")).toBe("");
    expect(setting("security.secret")).toBe("");
    expect(setting("not.a-credential")).toBe("plain-public-value");

    expect(summary).toEqual({
      "itsm_connections.config": { sealed: 0, resealed: 0, cleared: 0, moved: 2 },
      "servers.password": { sealed: 1, resealed: 2, cleared: 0, moved: 0 },
      "servers.rdpPassword": { sealed: 1, resealed: 0, cleared: 0, moved: 0 },
      "SshKey.privateKey": { sealed: 1, resealed: 1, cleared: 0, moved: 0 },
      "SshKey.passphrase": { sealed: 1, resealed: 1, cleared: 0, moved: 0 },
      "User.twoFactorSecret": { sealed: 1, resealed: 1, cleared: 0, moved: 0 },
      "ai_providers.apiKey": { sealed: 1, resealed: 1, cleared: 0, moved: 0 },
      "cloud_billing_accounts.credentialsEnc": { sealed: 1, resealed: 0, cleared: 0, moved: 0 },
      "itsm_connections.credentialsEnc": { sealed: 1, resealed: 0, cleared: 0, moved: 0 },
      "settings.value": { sealed: 1, resealed: 1, cleared: 2, moved: 0 },
    });
    const secrets = ["JBSWY3DPEHPK3PXP", "plain-password", "plain-rdp", "PLAIN KEY", "plain-passphrase", "sk-plain", "plain-billing", "config-token", "plain-itsm", "plain-setting", "legacy-token"];
    for (const line of lines) for (const secret of secrets) expect(line).not.toContain(secret);

    lines = [];
    // A second run finds nothing to do, also without the key.
    expect(await run(scope.client, {})).toEqual({});
    expect(lines).toEqual(["every stored secret is already sealed"]);
    expect(await snapshot()).toEqual(after);
  });

  it("stops before writing anything when a stored secret does not open with this installation's key, naming it but never its value", async () => {
    await prisma.sshKey.create({ data: { id: id("key-foreign"), name: id("key-foreign"), fingerprint: id("fp-foreign"), publicKey: "ssh-ed25519 AAAA",
      privateKey: legacySeal("-----BEGIN FOREIGN KEY-----", "another-installation-key") } });
    vi.stubEnv("ENCRYPTION_KEY", "another-installation-key");
    const foreignSeed = encrypt("FOREIGNSEED");
    vi.stubEnv("ENCRYPTION_KEY", KEY);
    await prisma.user.create({ data: { id: id("user-foreign"), username: id("user-foreign"), passwordHash: "hash", twoFactorSecret: foreignSeed } });
    await prisma.server.create({ data: { id: id("srv-plain"), name: id("srv-plain"), host: "192.0.2.20", username: "root", password: "still-plain" } });
    await prisma.itsmConnection.create({ data: { id: id("itsm-broken"), name: "broken", provider: "generic_webhook", credentialsEnc: "not json",
      config: { webhookUrl: "https://hooks.example.com/broken" } } });
    const before = await snapshot();

    const refusal = await run().then(() => null, (error: Error) => error.message);

    expect(refusal).toContain("3 stored secret(s) do not open with this installation's ENCRYPTION_KEY, so no stored secret was changed:");
    expect(refusal).toContain(`SshKey.privateKey id=${id("key-foreign")}: three-segment ciphertext`);
    expect(refusal).toContain(`User.twoFactorSecret id=${id("user-foreign")}: sealed under another key, or damaged`);
    expect(refusal).toContain(`itsm_connections.credentialsEnc id=${id("itsm-broken")}: does not open as a credentials object`);
    expect(refusal).toContain("Set ENCRYPTION_KEY to the key that sealed them");
    for (const secret of ["FOREIGN KEY", "FOREIGNSEED", "still-plain", "not json"]) expect(refusal).not.toContain(secret);
    expect(await snapshot()).toEqual(before);
  });

  it("authenticates sealed TOTP and WebDAV credentials only in a drill when a migration has no work", async () => {
    const secret = encrypt("JBSWY3DPEHPK3PXP");
    await prisma.user.create({ data: { id: id("sealed-totp"), username: id("sealed-totp"), passwordHash: "hash", twoFactorSecret: secret } });
    const webdavConfigEncrypted = encryptWebDavConfig({ endpoint: "https://dav.example.org/files", authType: "bearer", token: "node-token" });
    await prisma.storageNode.create({ data: { id: id("sealed-webdav"), name: id("sealed-webdav"), driver: "WEBDAV", basePath: "/", webdavConfigEncrypted } });
    const before = await snapshot();
    vi.stubEnv("ENCRYPTION_KEY", "rotated-key");
    await expect(run()).resolves.toEqual({});
    const verify = () => sealStoredSecrets(scope.client, () => {}, process.env, { verifyRestored: true });
    const refusal = await verify().then(() => "", (error: Error) => error.message);
    expect(refusal).toContain("User.twoFactorSecret id=" + id("sealed-totp"));
    expect(refusal).toContain("StorageNode.webdavConfigEncrypted id=" + id("sealed-webdav"));
    for (const value of [secret, webdavConfigEncrypted, "JBSWY3DPEHPK3PXP", "node-token"]) expect(refusal).not.toContain(value);
    vi.stubEnv("ENCRYPTION_KEY", KEY);
    await expect(verify()).resolves.toEqual({});
    expect(await snapshot()).toEqual(before);
  });

  it("refuses to seal without ENCRYPTION_KEY instead of inventing one", async () => {
    await prisma.server.create({ data: { id: id("srv-plain"), name: id("srv-plain"), host: "192.0.2.30", username: "root", password: "plain-password" } });
    const before = await snapshot();
    await expect(run(scope.client, {})).rejects.toThrow("ENCRYPTION_KEY is not set, and 1 stored secret(s) need sealing with it.");
    expect(await snapshot()).toEqual(before);
  });

  it("leaves a value rewritten while the step runs as its writer left it", async () => {
    await prisma.sshKey.create({ data: { id: id("key-rotated"), name: id("key-rotated"), fingerprint: id("fp-rotated"), publicKey: "ssh-ed25519 AAAA", privateKey: "old plain key" } });
    const rotated = encrypt("rotated key");
    let rotate = true;
    const racing: SqlClient = {
      query: (async (text: string, values?: unknown[]) => {
        if (rotate && text.trimStart().startsWith("UPDATE")) {
          rotate = false;
          await prisma.sshKey.update({ where: { id: id("key-rotated") }, data: { privateKey: rotated } });
        }
        return scope.client.query(text, values);
      }) as SqlClient["query"],
    };

    await run(racing);

    expect((await prisma.sshKey.findUnique({ where: { id: id("key-rotated") } }))!.privateKey).toBe(rotated);
    expect(lines).toContain("1 row(s) changed while they were sealed; reading them again");
  });
});
