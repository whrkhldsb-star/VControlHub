// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { activatePendingAgent, authenticateServerAgent, issueServerAgentToken, stageUnifiedAgentToken, tokenHash } from "@/lib/server/agent/identity";
import { countLostFileWrites, fileWriteFence, pollFileAgent } from "@/lib/storage/agent-file-queue";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

const MIGRATION = "20261221010000_operational_settings_rows_to_typed_tables";
const FENCE_SHARES = "20261221050200_file_write_fences_before_recorded_shares";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Releases before the typed operational tables kept install slots, write fences and offsite deletion intents as
 * private settings rows. The migration hands the hub what it could still use from them and removes the rows.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("operational settings rows from before the typed tables", () => {
  const id = "w3compat-" + randomUUID();
  const handover = `${id}-handover`, staged = `${id}-staged`, expired = `${id}-expired`, files = `${id}-files`;
  const missing = `${id}-deleted`;
  const share = { id: `${id}-share`, tokenHash: sha256(id + "share") };
  const legacyKeys = [handover, staged, expired, missing].map(server => "agent.install." + server);
  const destination = sha256(id);
  const objectKey = `${id}/daily.tar.gz`;
  const intentKey = `${destination}.${sha256(objectKey)}`;
  // The statements run over this suite's settings rows only: other suites share the database.
  const migrate = () => applyMigrationSql(MIGRATION, { settings: `"key" LIKE '%${id}%' OR "key" = 'backup-prune.pending.${intentKey}'` });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    vi.stubEnv("AUTH_SECRET", randomUUID());
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.server.createMany({ data: [handover, staged, expired, files].map(server => ({
      id: server, name: server, teamId: id, host: server + ".invalid", username: "fixture", managementMode: "AGENT" as const,
      ...(server === files && { agentTokenHash: id }),
    })) });
    await prisma.storageNode.create({ data: {
      id: share.id, teamId: id, name: share.id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { ...share, serverId: files, teamId: id, agentHash: id } },
    } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.setting.deleteMany({ where: { key: { in: legacyKeys } } });
    await prisma.setting.deleteMany({ where: { key: { startsWith: fileWriteFence(missing) } } });
    await prisma.offsiteBackupPendingDeletion.deleteMany({ where: { objectKey: { startsWith: id } } });
    await prisma.storageNode.deleteMany({ where: { id: share.id } });
    await prisma.server.deleteMany({ where: { id: { startsWith: id } } });
    await prisma.team.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("adopts an unexpired unified handover, which then switches the Agent on its candidate's first poll", async () => {
    const previous = await issueServerAgentToken(handover);
    const { token } = await prisma.$transaction(tx => stageUnifiedAgentToken(tx, handover, {}));
    const slot = await prisma.agentInstallSlot.findFirstOrThrow({ where: { serverId: handover } });
    await prisma.agentInstallSlot.delete({ where: { id: slot.id } });
    const proof = (slot.payload as { proof: string }).proof;
    const later = Date.now() + 60_000;
    await prisma.agentInstallSlot.create({ data: { serverId: staged, purpose: "windows", payload: { proof: "b".repeat(64) }, expiresAt: new Date(later) } });
    await prisma.setting.createMany({ data: [
      { key: "agent.install." + handover, value: `${slot.expiresAt.getTime()}.${proof}.unified` },
      // A server with a typed slot never read its row: the slot staged later stays the only candidate.
      { key: "agent.install." + staged, value: `${later}.${"a".repeat(64)}.unified` },
      { key: "agent.install." + expired, value: `${Date.now() - 1_000}.${"c".repeat(64)}.unified` },
      { key: "agent.install." + missing, value: `${later}.${"d".repeat(64)}.unified` },
    ] });

    await migrate();

    expect(await prisma.setting.count({ where: { key: { in: legacyKeys } } })).toBe(0);
    expect(await prisma.agentInstallSlot.findMany({ where: { serverId: { startsWith: id } }, select: { serverId: true, purpose: true, payload: true, expiresAt: true }, orderBy: { serverId: "asc" } }))
      .toEqual([
        { serverId: handover, purpose: "unified", payload: { proof }, expiresAt: slot.expiresAt },
        { serverId: staged, purpose: "windows", payload: { proof: "b".repeat(64) }, expiresAt: new Date(later) },
      ]);
    const candidate = tokenHash(token);
    expect(await authenticateServerAgent(token)).toMatchObject({ id: handover, agentTokenHash: candidate });
    expect(await activatePendingAgent(handover, candidate, "vch-agent/2.0")).toBe(true);
    expect(await prisma.server.findUniqueOrThrow({ where: { id: handover } })).toMatchObject({ agentTokenHash: candidate });
    expect(await authenticateServerAgent(previous)).toBeNull();
  });

  it("moves write fences into the typed table, where the share's pairing counts and releases them", async () => {
    await prisma.agentFileWriteFence.create({ data: { serverId: files, shareId: share.id, callId: "twin", tokenHash: share.tokenHash } });
    await prisma.setting.createMany({ data: [
      { key: fileWriteFence(files, "share-owned"), value: `share:${share.id}:${share.tokenHash}` },
      // Releases before shares were recorded owned a fence by the bare token hash.
      { key: fileWriteFence(files, "token-owned"), value: share.tokenHash },
      { key: fileWriteFence(files, "twin"), value: `share:${share.id}:${share.tokenHash}` },
      { key: fileWriteFence(missing, "gone"), value: `share:${share.id}:${share.tokenHash}` },
    ] });

    await migrate();

    const fences = () => prisma.agentFileWriteFence.findMany({
      where: { serverId: { startsWith: id } }, select: { serverId: true, shareId: true, callId: true, tokenHash: true }, orderBy: { callId: "asc" },
    });
    expect(await prisma.setting.count({ where: { OR: [files, missing].map(server => ({ key: { startsWith: fileWriteFence(server) } })) } })).toBe(0);
    expect(await fences()).toEqual([
      { serverId: files, shareId: share.id, callId: "share-owned", tokenHash: share.tokenHash },
      { serverId: files, shareId: null, callId: "token-owned", tokenHash: share.tokenHash },
      { serverId: files, shareId: share.id, callId: "twin", tokenHash: share.tokenHash },
    ]);
    expect(await countLostFileWrites(prisma, files)).toBe(3);
    // The next migration records the share that holds a token-owned fence's token.
    await applyMigrationSql(FENCE_SHARES, { agent_file_write_fences: `"serverId" LIKE '${id}%'` });
    expect((await fences()).find(fence => fence.callId === "token-owned")).toMatchObject({ shareId: share.id });

    for (const callId of ["share-owned", "token-owned"]) {
      await pollFileAgent(share.tokenHash, "root", true, { id: callId, result: { offset: 0 } }, 2);
    }
    expect(await countLostFileWrites(prisma, files)).toBe(1);
    // Running it again restores nothing that a receipt released.
    await migrate();
    expect((await fences()).map(fence => fence.callId)).toEqual(["twin"]);
  });

  it("drops offsite deletion intents kept in settings and keeps the typed ones", async () => {
    await prisma.setting.create({ data: { key: "backup-prune.pending." + intentKey, value: JSON.stringify({ key: objectKey }) } });
    await prisma.offsiteBackupPendingDeletion.create({ data: { destination, intentKey, objectKey, sizeBytes: BigInt(42), etag: "etag", lastModified: new Date() } });

    await migrate();

    expect(await prisma.setting.findUnique({ where: { key: "backup-prune.pending." + intentKey } })).toBeNull();
    expect(await prisma.offsiteBackupPendingDeletion.findUnique({ where: { intentKey } })).toMatchObject({ objectKey, sizeBytes: BigInt(42) });
  });
});
