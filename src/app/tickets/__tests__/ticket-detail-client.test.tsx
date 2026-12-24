import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { TicketDetailClient, type Ticket } from "../[id]/ticket-detail-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));

const initial: Ticket = {
  id: "ticket-1",
  title: "Database outage",
  description: "Primary database is unavailable",
  status: "OPEN",
  priority: "URGENT",
  createdBy: "user-1",
  assigneeId: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  closedAt: null,
  creator: { id: "user-1", username: "alice", displayName: "Alice" },
  assignee: null,
  comments: [],
};

const emptyTimeline = { events: [], related: { server: null, command: null, reverseTickets: [] } };

describe("TicketDetailClient", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (String(input).endsWith("/timeline")) return emptyTimeline;
      throw new Error(`Unexpected request: ${String(input)}`);
    });
  });

  it("keeps the customer next to the title and identifies the destination while replying", async () => {
    render(<TicketDetailClient initial={{ ...initial, customerName: "Acme" }} canManage />, { locale: "en" });
    const comment = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(comment, { target: { value: "Checking" } });
    expect(screen.getAllByText("Customer: Acme")).toHaveLength(2);
    expect(comment).toHaveAccessibleDescription("Customer: Acme");
  });

  it("assigns when the choice is applied, and exposes a refusal as a dismissible alert", async () => {
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Assignment API unavailable"));
    render(<TicketDetailClient initial={initial} canManage users={[{ id: "user-2", username: "ops", displayName: "Ops" }]} />, { locale: "en" });

    const assignee = await screen.findByRole("combobox", { name: "Assign to" });
    // Walking over the options assigns nobody.
    fireEvent.change(assignee, { target: { value: "user-2" } });
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(assignee, { target: { value: "" } });
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    fireEvent.change(assignee, { target: { value: "user-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Assignment API unavailable");
    expect(api.patch).toHaveBeenCalledExactlyOnceWith("/api/tickets/ticket-1", { assigneeId: "user-2" });
    // Not saved, and it says so: the choice stands beside its button.
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps naming the current assignee when that account is no longer among the choices", async () => {
    // Only accounts that can open the ticket are offered; one who has since lost access is still its assignee.
    const former = { id: "user-9", username: "former", displayName: "Former agent" };
    render(<TicketDetailClient initial={{ ...initial, assigneeId: former.id, assignee: former }} canManage users={[{ id: "user-2", username: "ops", displayName: "Ops" }]} />, { locale: "en" });

    const assignee = await screen.findByRole("combobox", { name: "Assign to" });
    expect(assignee).toHaveValue("user-9");
    expect(screen.getByRole("option", { name: "Former agent" })).toBeInTheDocument();
    expect(screen.getByText("Assignee: Former agent")).toBeInTheDocument();
  });

  it("prevents overlapping mutations while a comment is being submitted", async () => {
    let resolveComment!: (value: unknown) => void;
    const pendingComment = new Promise((resolve) => { resolveComment = resolve; });
    vi.mocked(api.post).mockReturnValueOnce(pendingComment);
    render(<TicketDetailClient initial={initial} canManage users={[]} />, { locale: "en" });

    fireEvent.change(await screen.findByLabelText("Add a comment"), { target: { value: "Investigating" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled());
    expect(api.post).toHaveBeenCalledWith("/api/tickets/ticket-1", { body: "Investigating" });
    expect(screen.getByRole("button", { name: "Move to In progress" })).toBeDisabled();
    resolveComment({ comment: { id: "comment-1", body: "Investigating", createdAt: "2026-01-01T01:00:00Z", author: initial.creator } });
    await waitFor(() => expect(screen.getByLabelText("Add a comment")).toHaveValue(""));
  });

  // An ITSM system's comment is stored as "[ITSM inbound] <text>": English in front of every such comment.
  it("marks a comment an ITSM system sent with a badge instead of the stored English prefix", async () => {
    const comments = [
      { id: "c1", body: "[ITSM inbound] Disk replaced by the vendor", createdAt: "2026-01-01T01:00:00Z", author: { id: "system", username: "system", displayName: null } },
      { id: "c2", body: "Looking into it", createdAt: "2026-01-01T02:00:00Z", author: initial.creator },
    ] as Ticket["comments"];
    render(<TicketDetailClient initial={{ ...initial, comments }} canManage={false} users={[]} />, { locale: "zh" });

    expect(await screen.findByText("Disk replaced by the vendor")).toBeInTheDocument();
    expect(screen.queryByText(/ITSM inbound/)).not.toBeInTheDocument();
    expect(screen.getAllByText("来自 ITSM")).toHaveLength(1);
    expect(screen.getByText("Looking into it")).toBeInTheDocument();
  });

  it("localizes statuses for linked commands and tickets", async () => {
    vi.mocked(api.get).mockResolvedValue({
      events: [],
      related: {
        server: null,
        command: { id: "command-1", title: "Restart database", command: "systemctl restart db", status: "PENDING_APPROVAL", createdAt: initial.createdAt },
        reverseTickets: [{ id: "ticket-2", title: "Database latency", status: "IN_PROGRESS" }],
      },
    });

    render(<TicketDetailClient initial={initial} canManage={false} />, { locale: "zh" });

    expect(await screen.findByText("Restart database · 等待审批")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Database latency · 处理中" })).toBeInTheDocument();
  });

  it("links the related command and server to pages that show them", async () => {
    // "Open command" went to /commands, a page that does not exist; "open server" to a parameter the server
    // list never read.
    vi.mocked(api.get).mockResolvedValue({
      events: [],
      related: {
        server: { id: "srv_9", name: "web 01 (prod)", host: "203.0.113.9" },
        command: { id: "command-1", title: "Restart database", command: "systemctl restart db", status: "COMPLETED", createdAt: initial.createdAt },
        reverseTickets: [],
      },
    });
    render(<TicketDetailClient initial={initial} canManage={false} />, { locale: "en" });
    expect(await screen.findByRole("link", { name: "Open command request" })).toHaveAttribute("href", "/requests?requestId=command-1");
    expect(screen.getByRole("link", { name: "Open server" })).toHaveAttribute("href", "/servers?query=web%2001%20(prod)");
  });

  it("does not say there is nothing when the timeline could not be read", async () => {
    // "No timeline events yet" and "Not linked" twice, with the reason three cards further down.
    let fail = true;
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (!String(input).endsWith("/timeline")) throw new Error(`Unexpected request: ${String(input)}`);
      if (fail) throw new Error("Timeline service unavailable");
      return { events: [{ id: "e1", at: initial.createdAt, type: "ticket.closed", title: "Closed" }], related: { server: null, command: null, reverseTickets: [] } };
    });
    render(<TicketDetailClient initial={initial} canManage />, { locale: "en" });

    expect(await screen.findByText("Timeline service unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No timeline events yet")).not.toBeInTheDocument();
    expect(screen.queryByText("Not linked")).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // Once: the event's headline was the same words as the chip beside it.
    expect(await screen.findAllByText("Ticket closed")).toHaveLength(1);
    expect(screen.queryByText("Timeline service unavailable")).not.toBeInTheDocument();
    expect(screen.getAllByText("Not linked")).toHaveLength(2);
  });

  it("a slow initial timeline does not put back the link saved after it", async () => {
    const server = (id: string, name: string) => ({ events: [], related: { server: { id, name, host: `${id}.test` }, command: null, reverseTickets: [] } });
    let answerInitial!: (value: unknown) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise((resolve) => { answerInitial = resolve; }));
    vi.mocked(api.post).mockResolvedValueOnce(server("new-server", "New linked server"));
    render(<TicketDetailClient initial={initial} canManage users={[]} />, { locale: "en" });

    const input = await screen.findByLabelText("Server ID");
    fireEvent.change(input, { target: { value: "new-server" } });
    fireEvent.click(screen.getByRole("button", { name: "Link server" }));
    expect(await screen.findByText(/New linked server/)).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/tickets/ticket-1/timeline", expect.anything());

    await act(async () => answerInitial(server("old-server", "Old linked server")));
    expect(screen.getByText(/New linked server/)).toBeInTheDocument();
    expect(screen.queryByText(/Old linked server/)).not.toBeInTheDocument();
    expect(input).toHaveValue("new-server");
  });

  it("keeps a next comment typed while the previous one was sending", async () => {
    let resolveComment!: (value: unknown) => void;
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => { resolveComment = resolve; }));
    render(<TicketDetailClient initial={initial} canManage users={[]} />, { locale: "en" });
    const box = await screen.findByLabelText("Add a comment");
    fireEvent.change(box, { target: { value: "First comment" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
    fireEvent.change(box, { target: { value: "Next comment draft" } });
    await act(async () => resolveComment({ comment: { id: "c1", body: "First comment", createdAt: "2026-01-01T01:00:00Z", author: initial.creator } }));
    expect(await screen.findByText("First comment")).toBeInTheDocument();
    expect(box).toHaveValue("Next comment draft");
  });
});

describe("TicketDetailClient: priority", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset().mockResolvedValue(emptyTimeline);
    vi.mocked(api.patch).mockReset();
  });

  it("lets a manager change the priority, and shows the SLA deadline that comes back with it", async () => {
    vi.mocked(api.patch).mockResolvedValueOnce({ ticket: { ...initial, priority: "LOW", slaDueAt: "2026-01-04T00:00:00Z", updatedAt: "2026-01-01T03:00:00Z" } });
    render(<TicketDetailClient initial={initial} canManage users={[]} />, { locale: "en" });

    const priority = await screen.findByRole("combobox", { name: "Priority" });
    expect(priority).toHaveValue("URGENT");
    fireEvent.change(priority, { target: { value: "LOW" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/tickets/ticket-1", { priority: "LOW" }));
    await waitFor(() => expect(priority).toHaveValue("LOW"));
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(screen.getByText(/Priority changed to Low/)).toBeInTheDocument();
    expect(screen.getByText(/restarts the SLA deadline from now/)).toBeInTheDocument();
  });

  it("says why when the change is refused, and leaves it to be applied", async () => {
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Priority API unavailable"));
    render(<TicketDetailClient initial={initial} canManage users={[]} />, { locale: "en" });
    const priority = await screen.findByRole("combobox", { name: "Priority" });
    fireEvent.change(priority, { target: { value: "HIGH" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Priority API unavailable");
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
  });

  it("offers no priority selector to a reader who cannot manage tickets", async () => {
    render(<TicketDetailClient initial={initial} canManage={false} users={[]} />, { locale: "en" });
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(screen.queryByRole("combobox", { name: "Priority" })).not.toBeInTheDocument();
  });
});
