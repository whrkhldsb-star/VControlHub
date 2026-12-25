import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildOutboundBody, normalizeInboundTicket, verifyInboundSignature } from "../adapters";

describe("ITSM adapters", () => {
  it("builds slack/generic outbound bodies", () => {
    const payload = {
      ticketId: "t1",
      title: "Disk full",
      description: "node-a disk > 90%",
      status: "OPEN",
      priority: "HIGH",
      eventType: "ticket.created",
    };
    const slack = buildOutboundBody("slack", payload, {});
    expect(JSON.parse(slack.body).text).toContain("Disk full");
    const generic = buildOutboundBody("generic_webhook", payload, { workspace: "ops" });
    const body = JSON.parse(generic.body);
    expect(body.source).toBe("vcontrolhub");
    expect(body.ticket.id).toBe("t1");
    expect(body.workspace).toBe("ops");
  });

  it("verifies HMAC signatures", () => {
    const secret = "s3cret";
    const raw = '{"hello":"world"}';
    const sig = createHmac("sha256", secret).update(raw).digest("hex");
    expect(verifyInboundSignature({ rawBody: raw, headerSignature: `sha256=${sig}`, secret }).ok).toBe(
      true,
    );
    expect(verifyInboundSignature({ rawBody: raw, headerSignature: sig, secret }).ok).toBe(true);
    expect(verifyInboundSignature({ rawBody: raw, headerSignature: "sha256=dead", secret }).ok).toBe(
      false,
    );
    expect(verifyInboundSignature({ rawBody: raw, headerSignature: null, secret }).ok).toBe(false);
    // Raw shared-secret-as-token must NOT authenticate (HMAC-only).
    expect(verifyInboundSignature({ rawBody: raw, headerSignature: secret, secret }).ok).toBe(false);
  });

  it("bounds every inbound field before it reaches a ticket", () => {
    const n = normalizeInboundTicket({
      eventType: "x".repeat(500),
      externalId: "e".repeat(1_000),
      ticket: { title: "t".repeat(5_000), description: "d".repeat(50_000), status: "s".repeat(100), id: "i".repeat(100) },
      comment: { body: "c".repeat(50_000) },
    });
    expect(n.eventType).toHaveLength(64);
    expect(n.externalId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(n.title).toHaveLength(256);
    expect(n.description).toHaveLength(10_000);
    expect(n.status).toHaveLength(32);
    expect(n.ticketId).toHaveLength(64);
    expect(n.commentBody).toHaveLength(10_000);
  });

  it("falls back to chat text for title and description and ignores blank fields", () => {
    const n = normalizeInboundTicket({ title: "   ", text: "  disk full on web-1  ", message: { nested: true } });
    expect(n.title).toBe("disk full on web-1");
    expect(n.description).toBe("disk full on web-1");
    expect(n.eventType).toBe("ticket.update");
    expect(n.externalId).toBeNull();
  });

  it("normalizes inbound ticket payloads", () => {
    const n = normalizeInboundTicket({
      eventType: "ticket.create",
      ticket: { title: "Need access", description: "VPN", priority: "high" },
      externalId: "ext-1",
    });
    expect(n.title).toBe("Need access");
    expect(n.externalId).toBe("ext-1");
    expect(n.eventType).toBe("ticket.create");
  });
});
