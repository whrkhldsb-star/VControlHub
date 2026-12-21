// @vitest-environment node
import { createHash, createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";

import { handleInboundWebhook } from "../service-inbound";

const MIGRATION = "20261221030000_itsm_receipts_of_prefixed_sender_ids";
const digest = (id: string) => "sha256:" + createHash("sha256").update(id).digest("hex");

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("ITSM receipts of sender ids that start with sha256: (PostgreSQL)", () => {
  const prefix = `w3compat2-itsm-${randomUUID()}`;
  const secret = "w3compat2-inbound-secret";
  let connectionId: string;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, name: prefix, slug: prefix } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
    const connection = await prisma.itsmConnection.create({ data: {
      name: prefix, provider: "webhook", direction: "inbound", enabled: true,
      credentialsEnc: encryptJsonCredentials({ webhookSecret: secret }), config: {}, teamId: prefix,
    } });
    connectionId = connection.id;
  });
  afterAll(async () => {
    await prisma.itsmEvent.deleteMany({ where: { teamId: prefix } });
    await prisma.ticket.deleteMany({ where: { teamId: prefix } });
    await prisma.itsmConnection.deleteMany({ where: { teamId: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.team.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  /** A receipt as releases before 2026-11-21 stored it: the sender's id as sent, cut to 256 characters. */
  const receipt = (externalId: string) => prisma.itsmEvent.create({ data: {
    connectionId, teamId: prefix, direction: "inbound", ownerBound: true, eventType: "ticket.create",
    externalId, status: "ok", payload: { applied: true, action: "create" },
  } });
  const stored = async (id: string) => (await prisma.itsmEvent.findUniqueOrThrow({ where: { id } })).externalId;
  const migrate = () => applyMigrationSql(MIGRATION, { itsm_events: `"connectionId" = '${connectionId}'` });
  const deliver = (json: Record<string, unknown>) => {
    const rawBody = JSON.stringify(json);
    return handleInboundWebhook({
      connectionId, rawBody, json, systemUserId: prefix,
      signatureHeader: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
    });
  };

  it("moves the receipt to the digest key, so a resend of the event is still answered from it", async () => {
    const literal = await receipt("sha256:order-17");
    await migrate();
    expect(await stored(literal.id)).toBe(digest("sha256:order-17"));

    const resend = await deliver({ externalId: "sha256:order-17", title: `${prefix} resend` });
    expect(resend.event.id).toBe(literal.id);
    expect(await prisma.ticket.count({ where: { teamId: prefix } })).toBe(0);

    await migrate();
    expect(await stored(literal.id)).toBe(digest("sha256:order-17"));
  });

  it("leaves every receipt whose digest it cannot be sure of", async () => {
    const cut = await receipt("sha256:" + "x".repeat(249));
    const shaped = await receipt(digest("elsewhere"));
    const wide = await receipt("sha256:订单-18");
    const taken = await receipt("sha256:order-19");
    const current = await receipt(digest("sha256:order-19"));
    await migrate();
    expect(await stored(cut.id)).toBe("sha256:" + "x".repeat(249));
    expect(await stored(shaped.id)).toBe(digest("elsewhere"));
    expect(await stored(wide.id)).toBe("sha256:订单-18");
    expect(await stored(taken.id)).toBe("sha256:order-19");
    expect(await stored(current.id)).toBe(digest("sha256:order-19"));
  });
});
