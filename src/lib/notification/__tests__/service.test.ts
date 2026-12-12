import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, pushUnreadCountMock, pushNotificationMock } = vi.hoisted(() => ({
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
  pushUnreadCountMock: vi.fn(),
  pushNotificationMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/notification/publisher", () => ({
  pushNotification: pushNotificationMock,
  pushUnreadCount: pushUnreadCountMock,
}));

const { announceStoredNotifications, listUserNotifications, getUnreadCount, readUnreadCount, markAsRead, markAllAsRead, deleteNotification, notifyDownloadResult, notificationContentData, notifyCommandPending } = await import("../service");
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
    await announceStoredNotifications([row]);
    const params = { sizes: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, { before: (-large).toString(), after: large.toString() }] };
    expect(notice?.messageParams).toEqual(params);
    expect(pushNotificationMock).toHaveBeenCalledWith(customer.userId, expect.objectContaining({ messageParams: params }));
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
      const payload = JSON.stringify([prismaMock.notification.create.mock.lastCall, pushNotificationMock.mock.lastCall]);
      expect(payload).toContain("cdn.test");
      expect(payload).not.toMatch(/path-token|query-token|alice:pass/);
    }
    await notifyDownloadResult("u_1", url, "failed", "HTTP 403 on /path-token?sig=query-token", "team_a");
    expect(prismaMock.notification.create.mock.lastCall?.[0].data).toMatchObject({
      messageCode: "downloadFailed", messageParams: { url: "cdn.test" },
    });
    expect(JSON.stringify(pushNotificationMock.mock.lastCall)).not.toMatch(/path-token|query-token/);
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

  it("pushes unread counts only after mark-as-read persistence completes", async () => {
    let resolveUpdate!: (value: { count: number }) => void;
    const updatePromise = new Promise<{ count: number }>((resolve) => {
      resolveUpdate = resolve;
    });
    prismaMock.$executeRaw.mockReturnValueOnce(updatePromise.then(r => r.count));
    prismaMock.notification.count.mockResolvedValueOnce(3);

    const resultPromise = markAsRead("n_1", customer);
    await Promise.resolve();

    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(pushUnreadCountMock).not.toHaveBeenCalled();

    resolveUpdate({ count: 1 });
    await expect(resultPromise).resolves.toEqual({ count: 1 });

    expect(prismaMock.notification.count).toHaveBeenCalledWith({
      where: { userId: "u_1", isRead: false },
    });
    expect(pushUnreadCountMock).toHaveBeenCalledWith("u_1", 3, expect.any(Number));
  });

  it("rejects mark-as-read when the notification does not belong to the user", async () => {
    prismaMock.$executeRaw.mockResolvedValueOnce(0);

    await expect(markAsRead("n_missing", customer)).rejects.toThrow("通知不存在或无权访问");
    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(pushUnreadCountMock).not.toHaveBeenCalled();
  });

  it("pushes zero unread count only after mark-all persistence completes", async () => {
    let resolveUpdate!: (value: { count: number }) => void;
    const updatePromise = new Promise<{ count: number }>((resolve) => {
      resolveUpdate = resolve;
    });
    prismaMock.$executeRaw.mockReturnValueOnce(updatePromise.then(r => r.count));

    const resultPromise = markAllAsRead(customer);
    await Promise.resolve();

    expect(pushUnreadCountMock).not.toHaveBeenCalled();

    resolveUpdate({ count: 4 });
    await expect(resultPromise).resolves.toEqual({ count: 4 });
    expect(pushUnreadCountMock).toHaveBeenCalledWith("u_1", 0, expect.any(Number));
  });

  it("after mark-all, pushes the count as it is then, not a blanket zero", async () => {
    // A notification created while the update ran is still unread; a late
    // "0" overwrote the badge that had just announced it.
    prismaMock.$executeRaw.mockResolvedValueOnce(1);
    prismaMock.notification.count.mockResolvedValueOnce(1);
    await markAllAsRead(customer);
    expect(prismaMock.notification.count).toHaveBeenCalledWith({ where: { userId: "u_1", isRead: false } });
    expect(pushUnreadCountMock).toHaveBeenLastCalledWith("u_1", 1, expect.any(Number));
  });

  it("pushes unread counts only after delete persistence completes", async () => {
    let resolveDelete!: (value: { count: number }) => void;
    const deletePromise = new Promise<{ count: number }>((resolve) => {
      resolveDelete = resolve;
    });
    prismaMock.$executeRaw.mockReturnValueOnce(deletePromise.then(r => r.count));
    prismaMock.notification.count.mockResolvedValueOnce(2);

    const resultPromise = deleteNotification("n_1", customer);
    await Promise.resolve();

    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(pushUnreadCountMock).not.toHaveBeenCalled();

    resolveDelete({ count: 1 });
    await expect(resultPromise).resolves.toEqual({ count: 1 });
    expect(pushUnreadCountMock).toHaveBeenCalledWith("u_1", 2, expect.any(Number));
  });

  it("rejects delete when the notification does not belong to the user", async () => {
    prismaMock.$executeRaw.mockResolvedValueOnce(0);

    await expect(deleteNotification("n_missing", customer)).rejects.toThrow("通知不存在或无权访问");
    expect(prismaMock.notification.count).not.toHaveBeenCalled();
    expect(pushUnreadCountMock).not.toHaveBeenCalled();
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
      createdAt: at,
    });

    it("publishes only the current customer's rows and explicitly public announcements", async () => {
      await announceStoredNotifications([
        row("current", "u1"),
        { ...row("former", "u1"), teamId: "team_b" },
        { ...row("private", "u1"), teamId: null, type: "system" },
        { ...row("broadcast", "u1"), teamId: null, type: "announcement" },
        { ...row("foreign-announcement", "u1"), teamId: "team_b", type: "announcement" },
      ]);
      expect(pushNotificationMock.mock.calls.map(([, notice]) => notice.id)).toEqual(["current", "broadcast"]);
    });

    it("announces every row, and each recipient's unread count once", async () => {
      prismaMock.notification.count.mockResolvedValue(2);

      await announceStoredNotifications([row("n1", "u1"), row("n2", "u2"), row("n3", "u1")]);

      expect(pushNotificationMock).toHaveBeenCalledTimes(3);
      expect(pushNotificationMock).toHaveBeenCalledWith("u1", {
        id: "n1",
        title: "title n1",
        message: "message n1",
        messageCode: "ticketSlaEscalated",
        messageParams: { title: "n1" },
        actionUrl: "/tickets/n1",
        teamId: "team_a",
        createdAt: at.toISOString(),
      });
      expect(pushNotificationMock).toHaveBeenCalledWith("u2", expect.objectContaining({ id: "n2" }));
      expect(pushNotificationMock).toHaveBeenCalledWith("u1", expect.objectContaining({ id: "n3" }));
      expect(pushUnreadCountMock).toHaveBeenCalledTimes(2);
      expect(pushUnreadCountMock).toHaveBeenCalledWith("u1", 2, expect.any(Number));
      expect(pushUnreadCountMock).toHaveBeenCalledWith("u2", 2, expect.any(Number));
    });

    it("reads nothing when there is nothing to announce", async () => {
      await announceStoredNotifications([]);
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(pushNotificationMock).not.toHaveBeenCalled();
    });

    it("keeps announcing the others when one recipient cannot be reached", async () => {
      pushNotificationMock.mockImplementationOnce(() => {
        throw new Error("bus down");
      });

      await announceStoredNotifications([row("n1", "u1"), row("n2", "u2")]);

      expect(pushNotificationMock).toHaveBeenCalledWith("u2", expect.objectContaining({ id: "n2" }));
      expect(pushUnreadCountMock).toHaveBeenCalledWith("u2", 0, expect.any(Number));
    });

    it("never fails the caller: the rows are stored whatever happens to the push", async () => {
      prismaMock.$queryRaw.mockRejectedValueOnce(new Error("database unavailable"));

      await expect(announceStoredNotifications([row("n1", "u1")])).resolves.toBeUndefined();

      expect(pushUnreadCountMock).not.toHaveBeenCalled();
    });
  });

});
