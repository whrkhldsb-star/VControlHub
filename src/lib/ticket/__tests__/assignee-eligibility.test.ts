import { beforeEach, describe, expect, it, vi } from "vitest";

import { permissionHoldersWhere, PLATFORM_ADMIN_WHERE } from "@/lib/auth/permission-holders";
import type { TeamSession } from "@/lib/auth/team-scope";
import { ValidationError } from "@/lib/errors";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";

type Account = {
  id: string;
  status?: "ACTIVE" | "DISABLED" | "PENDING_PASSWORD_RESET";
  admin?: boolean;
  member?: { teamId: string; permissions: string[]; archived?: boolean };
};
type Where = Record<string, unknown>;
type MembershipFilter = { is: { teamId: string; team?: { deletedAt: null }; identityTemplate?: { permissions: { has: string } } } };

/**
 * The account filters these tests meet, applied to fixture accounts the way the database would apply them. A
 * filter this does not know fails the test instead of matching everyone.
 */
function matches(account: Account, where: Where): boolean {
  return Object.entries(where).every(([key, value]) => {
    switch (key) {
      case "AND": return [value].flat().every((part) => matches(account, part as Where));
      case "OR": return (value as Where[]).some((part) => matches(account, part));
      case "id": return typeof value === "string" ? account.id === value : (value as { in: string[] }).in.includes(account.id);
      case "status": return (account.status ?? "ACTIVE") !== (value as { not: string }).not;
      case "roles": return (value as { some: { role: { key: string } } }).some.role.key === "admin" && account.admin === true;
      case "teamMembership": {
        const { teamId, team, identityTemplate } = (value as MembershipFilter).is;
        const member = account.member;
        return member !== undefined && member.teamId === teamId && (!team || !member.archived)
          && (!identityTemplate || member.permissions.includes(identityTemplate.permissions.has));
      }
      default: throw new Error(`unsupported account filter: ${key}`);
    }
  });
}

const { db } = vi.hoisted(() => ({
  db: {
    $queryRaw: vi.fn(), $transaction: vi.fn(),
    ticket: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    ticketEscalation: { create: vi.fn() },
    user: { findFirst: vi.fn(), findMany: vi.fn() },
    notification: { createManyAndReturn: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/ticket/outbox", () => ({ enqueueTicketEvent: vi.fn() }));
vi.mock("@/lib/notification/service", () => ({
  announceStoredNotifications: vi.fn(async () => undefined),
  notificationContentData: vi.fn(() => ({})),
  STORED_NOTIFICATION_SELECT: {},
}));

const { updateTicketStatus } = await import("../service");
const { getTicketDetail } = await import("../detail");
const { ticketAssigneeWhere } = await import("../assignee");

const accounts: Account[] = [
  { id: "u_root", admin: true },
  { id: "u_admin2", admin: true },
  { id: "u_admin_off", admin: true, status: "DISABLED" },
  { id: "u_cadmin", member: { teamId: "team_a", permissions: ["ticket:read", "ticket:manage"] } },
  { id: "u_agent", member: { teamId: "team_a", permissions: ["ticket:read"] } },
  { id: "u_reset", status: "PENDING_PASSWORD_RESET", member: { teamId: "team_a", permissions: ["ticket:read"] } },
  { id: "u_files", member: { teamId: "team_a", permissions: ["storage:read"] } },
  { id: "u_left", status: "DISABLED", member: { teamId: "team_a", permissions: ["ticket:read"] } },
  { id: "u_other", member: { teamId: "team_b", permissions: ["ticket:read"] } },
  { id: "u_gone", member: { teamId: "team_gone", permissions: ["ticket:read"], archived: true } },
  { id: "u_loose" },
];
/** Everyone above who can sign in and read a ticket of team_a. */
const canOpen = ["u_admin2", "u_agent", "u_cadmin", "u_reset", "u_root"];

const platformAdmin: TeamSession = { userId: "u_root", roles: ["admin"], currentTeamId: "team_a" };
const adminOfAllCustomers: TeamSession = { ...platformAdmin, currentTeamId: null };
const customerAdmin: TeamSession = { userId: "u_cadmin", roles: [], permissions: ["ticket:read", "ticket:manage"], currentTeamId: "team_a" };
const signedIn: Array<[string, TeamSession]> = [
  ["a platform administrator with that customer selected", platformAdmin],
  ["a platform administrator viewing all customers", adminOfAllCustomers],
  ["a customer administrator", customerAdmin],
];
const callers: Array<[string, TeamSession | undefined]> = [...signedIn, ["a writer without a session", undefined]];

const ticket = {
  id: "tk1", title: "Disk full", description: "d", status: "OPEN", priority: "NORMAL", teamId: "team_a" as string | null,
  createdBy: "u_cadmin", assigneeId: null as string | null, relatedServerId: null, relatedCommandId: null,
  createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"), closedAt: null, slaDueAt: null,
};
/** The row the service reads under its lock. */
let stored = { ...ticket };
const person = (id: string) => ({ id, username: id, displayName: null });
const found = (where: Where) => accounts.filter((account) => matches(account, where));

beforeEach(() => {
  vi.clearAllMocks();
  stored = { ...ticket };
  db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(db));
  db.ticket.findUnique.mockImplementation(async () => ({ ...stored }));
  db.ticket.findFirst.mockImplementation(async () => ({
    ...stored, creator: person(stored.createdBy), assignee: stored.assigneeId ? person(stored.assigneeId) : null, comments: [],
  }));
  db.ticket.update.mockImplementation(async ({ data }: { data: object }) => ({ ...stored, ...data }));
  db.user.findFirst.mockImplementation(async ({ where }: { where: Where }) => found(where)[0] ?? null);
  db.user.findMany.mockImplementation(async ({ where }: { where: Where }) => found(where).map((account) => person(account.id)));
  db.notification.createManyAndReturn.mockImplementation(async ({ data }: { data: unknown[] }) => data);
});

const assign = (assigneeId: string | null, session?: TeamSession) =>
  updateTicketStatus({ id: "tk1", assigneeId, session, skipItsmFanOut: true });
/** The accounts the detail page offers this caller. */
const offered = async (session: TeamSession) => {
  const detail = await getTicketDetail("tk1", session);
  if (detail.kind !== "ready") throw new Error(`ticket detail was ${detail.kind}`);
  return detail.props.users.map((user) => user.id).sort();
};
/** The accounts the write takes from this caller. */
const accepted = async (session?: TeamSession) => {
  const ids: string[] = [];
  for (const account of accounts) {
    if (await assign(account.id, session).then(() => true, () => false)) ids.push(account.id);
  }
  return ids.sort();
};

describe("a ticket is assigned only to an account that can open it", () => {
  describe.each(callers)("asked by %s", (_caller, session) => {
    it.each([
      ["an account of another customer", "u_other"],
      ["a disabled account of the ticket's customer", "u_left"],
      ["an account whose template has no ticket:read", "u_files"],
      ["a disabled platform administrator", "u_admin_off"],
      ["an account without a customer", "u_loose"],
      ["an account that does not exist", "u_ghost"],
      ["an empty account id", ""],
    ])("refuses %s", async (_target, assigneeId) => {
      await expect(assign(assigneeId, session)).rejects.toBeInstanceOf(ValidationError);
      expect(db.ticket.update).not.toHaveBeenCalled();
      expect(db.notification.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("accepts an active account of the ticket's customer that holds ticket:read", async () => {
      await expect(assign("u_agent", session)).resolves.toMatchObject({ assigneeId: "u_agent" });
      expect(db.ticket.update).toHaveBeenCalledWith(expect.objectContaining({ data: { assigneeId: "u_agent" } }));
    });
  });

  it.each([callers[0]!, callers[1]!, callers[3]!])("accepts an active platform administrator when asked by %s", async (_caller, session) => {
    await expect(assign("u_admin2", session)).resolves.toMatchObject({ assigneeId: "u_admin2" });
  });

  it("lets a platform administrator and a customer administrator take the ticket themselves", async () => {
    await expect(assign("u_root", platformAdmin)).resolves.toMatchObject({ assigneeId: "u_root" });
    await expect(assign("u_cadmin", customerAdmin)).resolves.toMatchObject({ assigneeId: "u_cadmin" });
  });

  it("keeps platform administrators out of a customer administrator's choices", async () => {
    // A customer account sees its own directory only: it is neither offered nor allowed to pick platform staff.
    expect(await offered(customerAdmin)).toEqual(["u_agent", "u_cadmin", "u_reset"]);
    await expect(assign("u_admin2", customerAdmin)).rejects.toBeInstanceOf(ValidationError);
  });

  it("hands a ticket without a customer to platform administrators only", async () => {
    stored = { ...ticket, teamId: null };
    expect(await offered(adminOfAllCustomers)).toEqual(["u_admin2", "u_root"]);
    await expect(assign("u_agent", adminOfAllCustomers)).rejects.toBeInstanceOf(ValidationError);
    await expect(assign("u_admin2", adminOfAllCustomers)).resolves.toMatchObject({ assigneeId: "u_admin2" });
  });

  it("does not count the accounts of an archived customer as readers of its tickets", async () => {
    stored = { ...ticket, teamId: "team_gone" };
    await expect(assign("u_gone")).rejects.toBeInstanceOf(ValidationError);
  });

  it.each(signedIn)("offers %s exactly the accounts the write accepts", async (_caller, session) => {
    const choices = await offered(session);
    expect(choices.length).toBeGreaterThan(0);
    expect(await accepted(session)).toEqual(choices);
    expect(choices.filter((id) => !canOpen.includes(id))).toEqual([]);
  });

  it("offers a platform administrator every account that can open the ticket, whichever customer is selected", async () => {
    expect(await offered(platformAdmin)).toEqual(canOpen);
    expect(await offered(adminOfAllCustomers)).toEqual(canOpen);
    expect(await accepted()).toEqual(canOpen);
  });

  it("offers no choices to a reader who cannot manage tickets", async () => {
    expect(await offered({ ...customerAdmin, permissions: ["ticket:read"] })).toEqual([]);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it("builds the rule from the shared permission-holder filter", () => {
    expect(ticketAssigneeWhere("team_a")).toEqual({ status: { not: "DISABLED" }, ...permissionHoldersWhere("ticket:read", "team_a") });
    expect(ticketAssigneeWhere(null)).toEqual({ status: { not: "DISABLED" }, ...PLATFORM_ADMIN_WHERE });
  });

  it("says why in the operator's language", async () => {
    const refusal = (locale: "en" | "zh") =>
      withApiCopyLocale(locale, () => assign("u_other", platformAdmin).then(() => null, (error: ValidationError) => error));
    const en = await refusal("en");
    expect(en).toBeInstanceOf(ValidationError);
    expect(en).toMatchObject({ status: 400, code: "VALIDATION_FAILED", details: { field: "assigneeId" } });
    expect(en?.message).toMatch(/cannot view the ticket/);
    expect((await refusal("zh"))?.message).toMatch(/无法查看此工单/);
  });

  it("tells the accepted assignee, in the ticket's customer", async () => {
    await assign("u_agent", platformAdmin);
    expect(db.notification.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(db.notification.createManyAndReturn.mock.calls[0]![0].data).toEqual([
      expect.objectContaining({ userId: "u_agent", teamId: "team_a", type: "ticket_assigned", actionUrl: "/tickets/tk1" }),
    ]);
  });
});

describe("a ticket whose assignee has lost access", () => {
  beforeEach(() => { stored = { ...ticket, assigneeId: "u_left" }; });

  it("still takes edits that leave the assignee alone", async () => {
    const edit = (change: { status?: string; priority?: string; assigneeId?: string }, session: TeamSession) =>
      updateTicketStatus({ id: "tk1", ...change, session, skipItsmFanOut: true });
    await expect(edit({ priority: "HIGH" }, platformAdmin)).resolves.toMatchObject({ priority: "HIGH", assigneeId: "u_left" });
    await expect(edit({ status: "IN_PROGRESS" }, customerAdmin)).resolves.toMatchObject({ status: "IN_PROGRESS", assigneeId: "u_left" });
    // A client that sends the unchanged assignee back with another field is not reassigning.
    await expect(edit({ status: "IN_PROGRESS", assigneeId: "u_left" }, platformAdmin)).resolves.toMatchObject({ assigneeId: "u_left" });
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it("can always be unassigned", async () => {
    for (const [, session] of callers) {
      await expect(assign(null, session)).resolves.toMatchObject({ assigneeId: null });
    }
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it("still names that assignee in the detail, outside the choices", async () => {
    expect(await getTicketDetail("tk1", platformAdmin)).toMatchObject({
      kind: "ready", props: { initial: { assigneeId: "u_left", assignee: { id: "u_left" } } },
    });
    expect(await offered(platformAdmin)).not.toContain("u_left");
  });

  it("cannot be given back to that account after someone else took it", async () => {
    stored = { ...ticket, assigneeId: "u_agent" };
    await expect(assign("u_left", platformAdmin)).rejects.toBeInstanceOf(ValidationError);
  });
});
