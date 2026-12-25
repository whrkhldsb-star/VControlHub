/** @vitest-environment node */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  statBackingObject: vi.fn(),
  streamStorageFile: vi.fn(),
  assertUploadDiskReserve: vi.fn(async () => undefined),
  resolveOutboundAddresses: vi.fn(),
  itsmConnectionFindUnique: vi.fn(),
  itsmEventFindFirst: vi.fn(),
  itsmEventCreate: vi.fn(),
  itsmEventUpdate: vi.fn(),
  teamCount: vi.fn(async () => 0),
  shareLinkFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
  fileEntryFindFirst: vi.fn(async () => null),
  userStorageAccessCount: vi.fn(async () => 0),
}));

vi.mock("@/lib/storage/fs-backend", () => ({
  statBackingObject: mocks.statBackingObject,
}));
vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    itsmConnection: { findUnique: mocks.itsmConnectionFindUnique },
    itsmEvent: {
      findFirst: mocks.itsmEventFindFirst,
      create: mocks.itsmEventCreate,
      update: mocks.itsmEventUpdate,
    },
    team: { count: mocks.teamCount },
    shareLink: { findUnique: mocks.shareLinkFindUnique },
    user: { findUnique: mocks.userFindUnique },
    fileEntry: { findFirst: mocks.fileEntryFindFirst },
    userStorageAccess: { count: mocks.userStorageAccessCount },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        shareLink: { findUnique: mocks.shareLinkFindUnique },
        itsmEvent: { findFirst: mocks.itsmEventFindFirst, update: mocks.itsmEventUpdate },
        $queryRaw: vi.fn(async () => [{ id: "evt_1" }]),
      }),
    ),
  },
}));
vi.mock("@/lib/crypto/service", () => ({
  isEncrypted: () => false,
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/ticket/service", () => ({
  createTicket: vi.fn(async () => ({ id: "tkt_1" })),
  addTicketComment: vi.fn(),
  updateTicketStatus: vi.fn(),
}));
vi.mock("@/lib/ticket/transaction", () => ({
  lockTicket: vi.fn(),
}));
import { ForbiddenError } from "@/lib/errors";
import { __clearDingTalkReplayCacheForTest, handleInboundWebhook } from "@/lib/itsm/service-inbound";

describe("DingTalk inbound signatures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __clearDingTalkReplayCacheForTest();
    mocks.teamCount.mockResolvedValue(0);
    mocks.fileEntryFindFirst.mockResolvedValue(null);
    mocks.userStorageAccessCount.mockResolvedValue(0);
  });

  it("Shard B P2-2: rejects replayed DingTalk (timestamp, sign) headers with a forged body", async () => {
    const secret = "dingtalk-secret-key";
    const ts = String(Date.now());
    const sign = createHmac("sha256", secret).update(`${ts}\n${secret}`).digest("base64");
    const headers = new Headers({ timestamp: ts, sign });

    mocks.itsmConnectionFindUnique.mockResolvedValue({
      id: "conn_ding",
      teamId: "team_1",
      provider: "dingtalk",
      direction: "inbound",
      enabled: true,
      credentialsEnc: JSON.stringify({ webhookSecret: secret }),
      config: JSON.stringify({ createOnInbound: true }),
    });
    mocks.itsmEventFindFirst.mockResolvedValue({
      id: "evt_1",
      connectionId: "conn_ding",
      teamId: "team_1",
      ownerBound: true,
      direction: "inbound",
      eventType: "ticket.create",
      status: "ok",
      ticketId: "tkt_1",
      payload: { action: "created" },
      createdAt: new Date(),
    });
    mocks.itsmEventCreate.mockResolvedValue({
      id: "evt_rej",
      connectionId: "conn_ding",
      teamId: "team_1",
      ownerBound: true,
      direction: "inbound",
      eventType: "security.rejected",
      status: "error",
      ticketId: null,
      payload: {},
      createdAt: new Date(),
    });

    // First delivery succeeds (note: use `id` so DingTalk normalizer extracts externalId)
    // The connection's own budget is charged only once the signature and the replay check have passed.
    const onVerified = vi.fn(async () => undefined);
    const first = await handleInboundWebhook({
      onVerified,
      connectionId: "conn_ding",
      rawBody: JSON.stringify({ id: "msg_1", title: "Legit" }),
      signatureHeader: null,
      headers,
      json: { id: "msg_1", title: "Legit" },
      systemUserId: "sys_1",
    });
    expect(first.action).toBe("created");
    expect(onVerified).toHaveBeenCalledOnce();

    // Replaying the exact same (timestamp, sign) with a different body/id must be rejected
    await expect(
      handleInboundWebhook({
        connectionId: "conn_ding",
        onVerified,
        rawBody: JSON.stringify({ id: "forged_2", title: "Forged Ticket" }),
        signatureHeader: null,
        headers,
        json: { id: "forged_2", title: "Forged Ticket" },
        systemUserId: "sys_1",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // Another hub instance has never seen the pair: the shared replay store still refuses it.
    __clearDingTalkReplayCacheForTest();
    await expect(handleInboundWebhook({
      connectionId: "conn_ding", rawBody: JSON.stringify({ id: "forged_3", title: "Forged Ticket" }), signatureHeader: null, headers,
      json: { id: "forged_3", title: "Forged Ticket" }, systemUserId: "sys_1", onVerified,
    })).rejects.toBeInstanceOf(ForbiddenError);
    expect(onVerified).toHaveBeenCalledOnce();
  });
});
