// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const { pushWhatWaits } = vi.hoisted(() => ({ pushWhatWaits: vi.fn(async () => undefined) }));
vi.mock("@/lib/notification/publisher", () => ({ pushUnreadCount: vi.fn(), pushNotification: vi.fn() }));
vi.mock("@/lib/notification/waiting-push", () => ({ pushWhatWaits, pushWaitingCommand: vi.fn() }));

import { announceWaitingCards } from "../waiting-cards";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("telling an owner that the AI waits (PostgreSQL)", () => {
  const id = `waiting-${randomUUID().slice(0, 8)}`;
  const admin = `${id}-admin`;
  const member = `${id}-member`;
  // A time of its own, so that no other file's cards fall into the window.
  const now = new Date("2031-05-06T10:00:00Z");
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1_000);

  async function card(owner: string, message: string, seconds: number, status: "PENDING_APPROVAL" | "REJECTED" = "PENDING_APPROVAL") {
    const conversationId = `${id}-${owner === admin ? "a" : "m"}`;
    await prisma.aiMessage.upsert({ where: { id: `${id}-${message}` }, update: {}, create: { id: `${id}-${message}`, conversationId, role: "ASSISTANT", content: "" } });
    return prisma.aiHostedAction.create({ data: { conversationId, messageId: `${id}-${message}`, actionType: "execute_command", actionName: "Execute command", effectiveRisk: "high", requesterId: owner, teamId: id, status, createdAt: ago(seconds) } });
  }
  const notices = (userId: string) => prisma.notification.findMany({ where: { userId, type: "ai_waiting" }, orderBy: { id: "asc" } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    const role = await prisma.role.upsert({ where: { key: "admin" }, update: {}, create: { key: "admin", name: "admin" } });
    await prisma.user.create({ data: { id: admin, username: admin, passwordHash: "x", status: "ACTIVE", roles: { create: { roleId: role.id } } } });
    await prisma.user.create({ data: { id: member, username: member, passwordHash: "x", status: "ACTIVE" } });
    const provider = await prisma.aiProvider.create({ data: { id, name: id, apiKey: "x", createdBy: admin } });
    for (const [key, owner] of [["a", admin], ["m", member]] as const) {
      await prisma.aiConversation.create({ data: { id: `${id}-${key}`, title: `清理磁盘 ${key}`, model: "m", providerId: provider.id, createdBy: owner, teamId: id } });
    }
  });
  beforeEach(() => pushWhatWaits.mockClear());
  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: [admin, member] } } });
    await prisma.aiConversation.deleteMany({ where: { id: { startsWith: id } } });
    await prisma.aiProvider.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id: { in: [admin, member] } } });
    await prisma.team.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("tells once per answer of the AI, after a minute, and only about cards that still wait", async () => {
    await card(admin, "one", 90);
    await card(admin, "one", 80);
    await card(admin, "fresh", 20);
    await card(admin, "answered", 120, "REJECTED");
    await card(admin, "old", 3_600);

    await expect(announceWaitingCards(now)).resolves.toEqual({ announced: 1 });
    await expect(announceWaitingCards(now)).resolves.toEqual({ announced: 0 });
    expect(await notices(admin)).toEqual([expect.objectContaining({
      id: `ai-waiting-${id}-one`, messageCode: "aiWaiting", messageParams: { conversation: "清理磁盘 a", count: 2 }, actionUrl: `/ai?c=${id}-a`, teamId: id,
      message: "对话“清理磁盘 a”里有 2 项操作等你确认。",
    })]);
    expect(pushWhatWaits).toHaveBeenCalledOnce();
    const compose = (pushWhatWaits.mock.calls as unknown as [[() => unknown]])[0]![0];
    expect(compose()).toEqual({ title: "AI 助手在等你确认", message: "对话“清理磁盘 a”里有 2 项操作等你确认。", path: `/ai?c=${id}-a` });

    // A minute later the fresh one has nobody looking either.
    await expect(announceWaitingCards(new Date(now.getTime() + 60_000))).resolves.toEqual({ announced: 1 });
  });

  it("keeps another account's conversation off the platform's channels", async () => {
    await card(member, "member", 90);
    await expect(announceWaitingCards(now)).resolves.toEqual({ announced: 1 });
    expect(await notices(member)).toHaveLength(1);
    expect(pushWhatWaits).not.toHaveBeenCalled();
  });
});
