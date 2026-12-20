import { expect, it, vi } from "vitest";
import { listTicketPage } from "@/lib/ticket/query";
import { ticketAssigneeChoicesWhere } from "@/lib/ticket/assignee";
import Page from "../page";
import TicketDetailPage from "../[id]/page";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { getTicketById } from "@/lib/ticket/service";
import { prisma } from "@/lib/db";

vi.mock("@/lib/auth/page-guard", () => ({
  requirePagePermission: vi.fn().mockResolvedValue({ userId: "reader", roles: [], permissions: ["ticket:read"], currentTeamId: "team" }),
}));
vi.mock("@/lib/ticket/service", () => ({
  getTicketById: vi.fn().mockResolvedValue({ id: "ticket", teamId: "team", createdAt: new Date(), updatedAt: new Date(), comments: [] }),
  countTickets: vi.fn().mockResolvedValue({ open: 0, inProgress: 0, resolved: 0, closed: 0, urgent: 0 }),
}));
vi.mock("@/lib/db", () => ({ prisma: { user: { findMany: vi.fn().mockResolvedValue([]) } } }));
vi.mock("@/lib/ticket/query", () => ({
  listTicketPage: vi.fn().mockResolvedValue({ tickets: [], total: 0, page: 1 }),
}));

it("queries the RSC first page with the stored status and priority spellings", async () => {
  await Page({ searchParams: Promise.resolve({ status: "open", priority: "critical" }) });
  expect(listTicketPage).toHaveBeenCalledWith(expect.objectContaining({
    userId: "reader", includeAll: false, query: expect.objectContaining({ status: "OPEN", priority: "URGENT" }),
  }));
});

it("pages and searches the accounts the ticket may be assigned to", async () => {
  const manager = { userId: "manager", username: "manager", roles: [], currentTeamId: "team",
    permissions: ["ticket:manage" as const], mustChangePassword: false };
  vi.mocked(requirePagePermission).mockResolvedValueOnce(manager);
  await TicketDetailPage({ params: Promise.resolve({ id: "ticket" }), searchParams: Promise.resolve({ q: "ops_1", usersPage: "2" }) });
  expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
    take: 201, skip: 200, orderBy: [{ username: "asc" }, { id: "asc" }],
    where: { AND: [
      // The filter the write checks: readers of the ticket's customer, within the manager's own directory.
      ticketAssigneeChoicesWhere("team", manager),
      { OR: [{ username: { contains: "ops\\_1", mode: "insensitive" } }, { displayName: { contains: "ops\\_1", mode: "insensitive" } }] },
    ] },
  }));
  expect(ticketAssigneeChoicesWhere("team", manager)).toEqual({ AND: [
    expect.objectContaining({ status: { not: "DISABLED" } }),
    { OR: [{ id: "manager" }, { teamMembership: { is: { teamId: "team" } } }] },
  ] });
});

it("[U5-16] describes a ticket to its submitter without promising to change the assignee", async () => {
  vi.mocked(getTicketById).mockResolvedValueOnce({
    id: "ticket", teamId: "team", title: "需要只读账号", creator: { id: "reader" }, assignee: null,
    createdAt: new Date(), updatedAt: new Date(), comments: [],
  } as never);
  const page = JSON.stringify(await TicketDetailPage({ params: Promise.resolve({ id: "ticket" }) }));
  expect(page).toContain("查看工单详情、跟进进度和添加评论");
  expect(page).not.toContain("调整处理人");
});
