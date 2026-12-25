import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, publish } = vi.hoisted(() => ({
  prismaMock: {
    $transaction<T>(callback: (tx: unknown) => T) { return callback(this); },
    notification: {
      create: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    // readUnreadCount: one statement returning the count and its read time.
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  },
  publish: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ publish }) }));

const { announceStoredNotifications, listUserNotifications, getUnreadCount, readUnreadCount, markAsRead, markAllAsRead, deleteNotification, notifyDownloadResult, notificationContentData, notifyCommandPending } = await import("../service");
const { getVisibleNotificationForPush } = await import("../inbox");
const { setBackgroundCopyLocale } = await import("@/lib/i18n/api-copy");

const customer = { userId: "u_1", roles: [], currentTeamId: "team_a" };

describe("notification service state synchronization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.notification.count.mockResolvedValue(0);
    prismaMock.notification.findMany.mockResolvedValue([]);
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.user.findUnique.mockResolvedValue({
      roles: [], teamMembership: { teamId: "team_a", team: { deletedAt: null } },
    });
    let readAt = 0;
    prismaMock.$queryRaw.mockImplementation(async (_sql: TemplateStringsArray, inbox: { values: string[] }) => [
      { count: await prismaMock.notification.count({ where: { userId: inbox.values[0], isRead: false } }), asOfUs: BigInt(++readAt) },
    ]);
  });

  it("words a nested task error for both a live socket and the stored fallback", async () => {
    const error = encodeStructuredMessage({ code: "backend.stored.executionFailed", params: {
      message: encodeStructuredMessage({ code: "backend.stored.backupPendingTimeout" }),
    } });
    const data = notificationContentData({ notice: { code: "taskFailedOnce", params: { task: "nightly", error } } });
    expect(data.message).not.toContain("vch:msg:");
    prismaMock.$queryRaw.mockResolvedValueOnce([{ ...data, id: "n1", type: "task_consecutive_failed", createdAt: new Date() }]);
    const pushed = await getVisibleNotificationForPush(customer.userId, "n1");
    expect(JSON.stringify(pushed)).not.toContain("vch:msg:");
    expect(pushed?.messageParams).toMatchObject({
      error: "执行失败：等待超时仍没有执行器领取", errorEn: expect.stringMatching(/^Execution failed: /),
    });
  });

  it("serializes count timestamps and nested inbox and push parameters without rounding large integers", async () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    const large = max + BigInt(2);
    const row = {
      id: "n1", userId: customer.userId, type: "system", teamId: customer.currentTeamId, createdAt: new Date(),
      title: "title", message: "body", messageCode: null, actionUrl: null,
      messageParams: { sizes: [max, -max, { before: -large, after: large }] },
    };
    prismaMock.notification.findMany.mockResolvedValueOnce([row]);
    const [notice] = await listUserNotifications(customer);
    prismaMock.$queryRaw.mockResolvedValueOnce([row]);
    const visible = await getVisibleNotificationForPush(customer.userId, row.id);
    const params = { sizes: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, { before: (-large).toString(), after: large.toString() }] };
    expect(notice?.messageParams).toEqual(params);
    expect(visible?.messageParams).toEqual(params);
    for (const value of [max, -max, large, -large]) {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ count: 1, asOfUs: value }]);
      const stamp = await readUnreadCount(customer.userId);
      expect(stamp.asOfUs).toBe(value >= -max && value <= max ? Number(value) : value.toString());
    }
  });

  it("keeps signed source URLs out of stored and pushed download copy", async () => {
    const url = "https://alice:pass@cdn.test/path-token?sig=query-token";
    prismaMock.notification.create.mockImplementation(async ({ data }) => ({ id: "n", createdAt: new Date(), ...data }));
    for (const status of ["completed", "failed"] as const) {
      await notifyDownloadResult("u_1", url, status, `Failed to fetch ${url}`, "team_a");
      const payload = JSON.stringify([prismaMock.notification.create.mock.lastCall, publish.mock.calls]);
      expect(payload).toContain("cdn.test");
      expect(payload).not.toMatch(/path-token|query-token|alice:pass/);
    }
    await notifyDownloadResult("u_1", url, "failed", "HTTP 403 on /path-token?sig=query-token", "team_a");
    expect(prismaMock.notification.create.mock.lastCall?.[0].data).toMatchObject({
      messageCode: "downloadFailed", messageParams: { url: "cdn.test" },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toMatch(/path-token|query-token/);
    await notifyDownloadResult("u_1", url, "failed", { key: "notification.reason.downloadTimedOut" }, "team_a");
    expect(prismaMock.notification.create.mock.lastCall?.[0].data.messageParams).toEqual({
      url: "cdn.test", errorKey: "notification.reason.downloadTimedOut",
    });
  });

  it("applies the same customer and explicit announcement predicate to reads and every mutation", async () => {
    prismaMock.notification.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.deleteMany.mockResolvedValue({ count: 1 });
    await listUserNotifications(customer);
    await getUnreadCount(customer);
    expect(prismaMock.$queryRaw.mock.calls[0]![1].values).toEqual(expect.arrayContaining(["u_1", "team_a", "announcement"]));
    expect(prismaMock.$queryRaw.mock.calls[1]![1].text).toContain("user_server_access");
    await markAsRead("one", customer);
    await markAllAsRead(customer);
    await deleteNotification("two", customer);
    const filters = prismaMock.$executeRaw.mock.calls.map(([, filter]) => filter);
    expect(filters).toHaveLength(3);
    for (const filter of filters) {
      expect(filter.text).toContain("user_server_access");
      expect(filter.values).toEqual(expect.arrayContaining(["u_1", "team_a", "announcement"]));
    }
    expect(filters[0].values).toContain("one");
    expect(filters[1].text).toContain('NOT n."isRead"');
    expect(filters[2].values).toContain("two");
  });

  it("scopes id-only page and socket reads to live membership, including after a transfer", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ id: "u_1", roles: [], teamMembership: { teamId: "team_b", team: { deletedAt: null }, identityTemplate: { permissions: [] } } });
    await listUserNotifications("u_1");
    expect(prismaMock.$queryRaw.mock.calls[0]![1].values).toContain("team_b");
    await readUnreadCount("u_1");
    const [query, inbox] = prismaMock.$queryRaw.mock.calls.at(-1)!;
    expect(query.join("?")).toContain('AND n."isRead" = false');
    expect(inbox.values).toEqual(["u_1", "announcement"]);
    expect(inbox.text).toContain('n."teamId" = t.id');
    expect(inbox.text).toContain('n."teamId" IS NULL AND n.type = $2');
  });

  it("limits unassigned customers to announcements and lets admins read their whole inbox", async () => {
    await listUserNotifications({ ...customer, currentTeamId: null });
    expect(prismaMock.$queryRaw.mock.calls[0]![1].values).toContain(null);
    await listUserNotifications({ ...customer, roles: ["admin"] });
    expect(prismaMock.notification.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { userId: "u_1" } }));
  });

  it.each([
    { action: "mark-as-read", update: () => markAsRead("n_1", customer) },
    { action: "mark-all", update: () => markAllAsRead(customer) },
    { action: "delete", update: () => deleteNotification("n_1", customer) },
  ])("invalidates the badge only after $action commits and leaves counting to the subscriber", async ({ update }) => {
    const write = Promise.withResolvers<number>();
    prismaMock.$executeRaw.mockReturnValueOnce(write.promise);
    const pending = update();
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();

    write.resolve(1);
    await expect(pending).resolves.toEqual({ count: 1 });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(publish.mock.calls).toEqual([["u_1", { type: "unread_count" }]]);
  });

  it.each([
    { action: "mark-as-read", change: markAsRead },
    { action: "delete", change: deleteNotification },
  ])("rejects $action for an inaccessible notification without announcing a change", async ({ change }) => {
    prismaMock.$executeRaw.mockResolvedValueOnce(0);
    await expect(change("n_missing", customer)).rejects.toThrow("通知不存在或无权访问");
    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("notifyCommandPending notifies administrators and the customer's approvers when teamId set", async () => {
    prismaMock.user.findMany.mockResolvedValueOnce([{ id: "a1" }, { id: "a2" }]);
    prismaMock.notification.create.mockImplementation(async ({ data }) => ({ id: "n", ...data, createdAt: new Date() }));
    prismaMock.notification.count.mockResolvedValue(0);

    await notifyCommandPending("requester", "reboot edge", "team_a");

    expect(prismaMock.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: ["command:approve", "command:read"].map(permission => ({ OR: [
            { roles: { some: { role: { key: "admin" } } } },
            { teamMembership: { is: { teamId: "team_a", team: { deletedAt: null }, identityTemplate: { permissions: { has: permission } } } } },
          ] })),
        }),
      }),
    );
  });

  it("notifyCommandPending restricts null-team requests to platform administrators", async () => {
    prismaMock.user.findMany.mockResolvedValueOnce([{ id: "a1" }]);
    prismaMock.notification.create.mockImplementation(async ({ data }) => ({ id: "n", ...data, createdAt: new Date() }));
    prismaMock.notification.count.mockResolvedValue(0);

    await notifyCommandPending("requester", "reboot edge", null);

    const where = prismaMock.user.findMany.mock.calls.at(-1)![0].where;
    // No broadcast to any customer's approvers; only platform administrators.
    expect(where.OR).toBeUndefined();
    const adminOnly = { roles: { some: { role: { key: "admin" } } } };
    expect(where.AND).toEqual([adminOnly, adminOnly]);
  });

  it("stores the fallback text in the process's language", () => {
    // The text a reader sees when it cannot be rendered from the code (an API
    // client, an older page). The worker wrote it in Chinese on any platform.
    const notice = { code: "ticketSlaEscalated" as const, params: { title: "Disk", fromKey: "ticketsDetail.priority.NORMAL", toKey: "ticketsDetail.priority.HIGH" } };
    const chinese = notificationContentData({ notice });
    setBackgroundCopyLocale("en");
    try {
      const english = notificationContentData({ notice });
      expect(english.messageCode).toBe("ticketSlaEscalated");
      expect(english.title).not.toBe(chinese.title);
      expect(english.title).toMatch(/[A-Za-z]{4}/);
      expect(english.title).not.toMatch(/[\u4e00-\u9fff]/);
    } finally {
      setBackgroundCopyLocale(undefined);
    }
    expect(chinese.title).toMatch(/[\u4e00-\u9fff]/);
  });

  describe("rows stored without createNotification", () => {
    // The bell shows the toast and the badge from pushes while its socket is
    // connected: a row nobody announced stayed invisible until the next reload.
    const at = new Date("2026-11-11T00:00:00Z");
    const row = (id: string, userId: string) => ({
      id,
      userId,
      type: "ticket_escalation",
      title: `title ${id}`,
      message: `message ${id}`,
      messageCode: "ticketSlaEscalated",
      messageParams: { title: id },
      actionUrl: `/tickets/${id}`,
      teamId: "team_a",
      isRead: false,
      createdAt: at,
    });

    it("leaves membership, protected content and badge reads to the instance with a live socket", async () => {
      prismaMock.$queryRaw.mockResolvedValue([]);
      await announceStoredNotifications([
        { ...row("command", "u1"), type: "command_failed" },
        { ...row("alert", "u1"), type: "server_alert", actionUrl: "/alert-rules?incident=private" },
        { ...row("former", "u1"), teamId: "team_b" },
      ]);
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(prismaMock.notification.count).not.toHaveBeenCalled();
      expect(publish.mock.calls).toEqual([
        ["u1", { type: "notification", data: { id: "command" } }],
        ["u1", { type: "notification", data: { id: "alert" } }],
        ["u1", { type: "notification", data: { id: "former" } }],
        ["u1", { type: "unread_count" }],
      ]);
    });

    it("announces every row and invalidates each recipient's unread count once", async () => {
      await announceStoredNotifications([row("n1", "u1"), row("n2", "u2"), row("n3", "u1")]);
      expect(publish.mock.calls).toEqual([
        ["u1", { type: "notification", data: { id: "n1" } }],
        ["u1", { type: "notification", data: { id: "n3" } }],
        ["u1", { type: "unread_count" }],
        ["u2", { type: "notification", data: { id: "n2" } }],
        ["u2", { type: "unread_count" }],
      ]);
    });

    it("reads nothing when there is nothing to announce", async () => {
      await announceStoredNotifications([]);
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it("keeps announcing the others when one recipient cannot be reached", async () => {
      publish.mockImplementationOnce(() => {
        throw new Error("bus down");
      });

      await announceStoredNotifications([row("n1", "u1"), row("n2", "u2")]);

      expect(publish).toHaveBeenCalledWith("u2", { type: "notification", data: { id: "n2" } });
      expect(publish).toHaveBeenCalledWith("u2", { type: "unread_count" });
    });

    it("never fails the caller: the rows are stored whatever happens to the push", async () => {
      publish.mockImplementationOnce(() => { throw new Error("bus down"); });
      await expect(announceStoredNotifications([row("n1", "u1")])).resolves.toBeUndefined();
      expect(publish).toHaveBeenCalledOnce();
    });
  });

});
