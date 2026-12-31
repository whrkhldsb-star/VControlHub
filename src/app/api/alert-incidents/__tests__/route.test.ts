import { beforeEach, describe, expect, it, vi } from "vitest";

import { NotFoundError } from "@/lib/errors";

/**
 * Contract tests for `/api/alert-incidents`.
 *
 * Both methods are for `notification:manage` (an API token needs that scope; a browser session without it
 * is admitted only for the rules that name it on call — see src/lib/alert/__tests__/on-call-access-and-test-sends.test.ts). The tenant boundary lives in
 * `@/lib/alert/incidents` (see `src/lib/alert/__tests__/incidents.test.ts`),
 * which cross-checks the incident's rule *and* its server against `teamWhere`
 * and throws NotFoundError — deliberately not ForbiddenError — for anything
 * outside the caller's team, so an ack attempt cannot be used to probe which
 * incident ids exist. This file pins what the route itself owns:
 *
 * 1. The session reaches both service calls. `listAlertIncidents({})` with no
 *    session applies **no** team filter, so dropping that argument would list
 *    every tenant's incidents — the projection below would happily serialise
 *    other teams' server names and alert messages.
 * 2. The GET projection is a fixed allow-list, not a spread of the Prisma row.
 *    Incidents carry a `rule` relation and an `acknowledgedBy` user; only three
 *    fields of that user (id/username/displayName) may cross the wire.
 * 3. `status` is validated by `parseSearchParams` *inside* the handler rather
 *    than by the guard's `querySchema`, so its rejection has to arrive as a 400
 *    through `apiCatch` — a plain `Error` there would become a 500.
 */
const mocks = vi.hoisted(() => ({
  listAlertIncidents: vi.fn(),
  acknowledgeAlertIncident: vi.fn(),
  resolveAlertIncidentManually: vi.fn(),
  hasAlertOnCallDuty: vi.fn(),
  auditUserAction: vi.fn(),
  incidentDataStops: vi.fn(async () => new Map<string, Date | null>()),
  guardCalls: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/alert/incidents", () => ({
  listAlertIncidents: mocks.listAlertIncidents,
  acknowledgeAlertIncident: mocks.acknowledgeAlertIncident,
  resolveAlertIncidentManually: mocks.resolveAlertIncidentManually,
  hasAlertOnCallDuty: mocks.hasAlertOnCallDuty,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/operation-task/service", () => ({ remediationJobs: async () => new Map() }));
vi.mock("@/lib/alert/incident-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alert/incident-access")>()),
  incidentDataStops: mocks.incidentDataStops,
}));

vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: vi.fn(async (request: Request, options: any, handler: any) => {
    mocks.guardCalls.push(options);
    let body: unknown = undefined;
    if (options.bodySchema) {
      const raw = await request.clone().json().catch(() => undefined);
      const parsed = options.bodySchema.safeParse(raw);
      if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
      body = parsed.data;
    }
    try {
      return await handler({ session, body });
    } catch (error) {
      // Mirror the real guard: an AppError keeps its own status.
      const status = (error as { status?: number }).status ?? options.errorStatus ?? 500;
      return Response.json({ error: (error as Error).message }, { status });
    }
  }),
}));

const session = {
  userId: "u_1",
  username: "op",
  roles: ["operator"],
  mustChangePassword: false,
  currentTeamId: "team_1",
};

const route = await import("../route");

/** A full incident row, including the relations the projection must narrow. */
function incidentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "inc_1",
    fingerprint: "fp-1",
    ruleId: "rule_1",
    serverId: "srv_1",
    serverName: "web-01",
    metric: "cpu",
    operator: "gt",
    threshold: 90,
    value: 97.5,
    status: "OPEN",
    level: "warning",
    title: "CPU high",
    message: "cpu 97.5% > 90%",
    acknowledgedAt: null as Date | null,
    acknowledgedBy: null as null | { id: string; username: string; displayName: string | null },
    escalatedAt: null as Date | null,
    lastNotifiedAt: null as Date | null,
    resolvedAt: null as Date | null,
    recentOpenings: [] as Date[],
    pushesHeld: false,
    createdAt: new Date("2026-08-31T10:00:00.000Z"),
    // The caller's own rule; a platform rule (teamId null) is covered separately.
    rule: { id: "rule_1", name: "cpu guard", escalationMinutes: 15, onCallUserIds: ["u_2"], teamId: "team_1", team: { name: "Ops" } },
    ...overrides,
  };
}

function req(method: string, body?: unknown, url = "https://a.test/api/alert-incidents") {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("/api/alert-incidents", () => {
  const openedAt = "2026-08-31T10:00:00.000Z";
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guardCalls.length = 0;
    mocks.listAlertIncidents.mockReset();
    mocks.acknowledgeAlertIncident.mockReset();
    mocks.listAlertIncidents.mockResolvedValue([incidentRow()]);
    mocks.acknowledgeAlertIncident.mockResolvedValue({ id: "inc_1", status: "ACKNOWLEDGED", teamId: "team_1" });
  });

  describe("guard options", () => {
    it("gates API tokens on notification:manage for both methods", async () => {
      const bearer = (method: string, body?: unknown) => {
        const request = req(method, body);
        request.headers.set("authorization", "Bearer vch_token");
        return request;
      };
      await route.GET(bearer("GET"));
      await route.POST(bearer("POST", { incidentId: "inc_1", openedAt }));
      expect(mocks.guardCalls.map((o) => o.tokenPermissions)).toEqual([
        ["notification:manage"],
        ["notification:manage"],
      ]);
    });

    it("admits a signed-in browser session and decides in the handler (managers, or the on-call accounts)", async () => {
      await route.GET(req("GET"));
      await route.POST(req("POST", { incidentId: "inc_1", openedAt }));
      expect(mocks.guardCalls.map((o) => [o.permission, o.requireAuth])).toEqual([[undefined, true], [undefined, true]]);
      // The operator session of this file manages alerts: the whole scope, not the on-call slice.
      expect(mocks.hasAlertOnCallDuty).not.toHaveBeenCalled();
    });

    it("rate-limits both methods", async () => {
      await route.GET(req("GET"));
      await route.POST(req("POST", { incidentId: "inc_1", openedAt }));
      expect(mocks.guardCalls.every((o) => Boolean(o.rateLimit))).toBe(true);
    });
  });

  describe("GET", () => {
    it("passes the session so incidents stay team-scoped", async () => {
      const res = await route.GET(req("GET"));
      expect(res.status).toBe(200);
      // A page of 100, asked for one more to know whether another follows.
      expect(mocks.listAlertIncidents).toHaveBeenCalledWith({ status: undefined, session, onCallOnly: false, cursor: null, take: 101 });
    });

    it("forwards a status filter", async () => {
      await route.GET(req("GET", undefined, "https://a.test/api/alert-incidents?status=RESOLVED"));
      expect(mocks.listAlertIncidents).toHaveBeenCalledWith({ status: "RESOLVED", session, onCallOnly: false, cursor: null, take: 101 });
    });

    it("pins an authorized linked row outside the first page using the same scope", async () => {
      mocks.listAlertIncidents.mockResolvedValueOnce([incidentRow({ id: "target", status: "ACKNOWLEDGED" })]);
      const res = await route.GET(req("GET", undefined, "https://a.test/api/alert-incidents?focus=target"));
      expect(mocks.listAlertIncidents).toHaveBeenNthCalledWith(1, { incidentId: "target", session, onCallOnly: false, take: 1 });
      expect(mocks.listAlertIncidents).toHaveBeenNthCalledWith(2, { status: "ACTIVE", session, onCallOnly: false, cursor: null, take: 101 });
      expect((await res.json()).incidents.map((row: { id: string }) => row.id)).toEqual(["target", "inc_1"]);
    });

    it("rejects an unknown status as 400, not 500", async () => {
      const res = await route.GET(req("GET", undefined, "https://a.test/api/alert-incidents?status=BROKEN"));
      expect(res.status).toBe(400);
      expect(mocks.listAlertIncidents).not.toHaveBeenCalled();
    });

    it("projects a fixed field set and serialises the dates as ISO strings", async () => {
      const res = await route.GET(req("GET"));
      const payload = (await res.json()) as { incidents: Array<Record<string, unknown>> };
      expect(payload.incidents).toHaveLength(1);
      expect(payload.incidents[0]).toEqual({
        id: "inc_1",
        fingerprint: "fp-1",
        ruleId: "rule_1",
        ruleName: "cpu guard",
        ruleTeamName: "Ops",
        serverId: "srv_1",
        serverName: "web-01",
        metric: "cpu",
        operator: "gt",
        threshold: 90,
        value: 97.5,
        status: "OPEN",
        level: "warning",
        title: "CPU high",
        message: "cpu 97.5% > 90%",
        acknowledgedAt: null,
        acknowledgedBy: null,
        escalatedAt: null,
        lastNotifiedAt: null,
        pendingNotifyChannels: [],
        nextNotifyAt: null,
        lastNotifyError: null,
        resolvedAt: null,
        createdAt: "2026-08-31T10:00:00.000Z",
        escalationMinutes: 15,
        onCallUserIds: ["u_2"],
        canAcknowledge: true,
        ownedByPlatform: false,
        dataStopped: null,
        openingsInDay: 0,
        pushesHeld: false,
      });
    });

    it("[F-21] says since when an open measurement incident's server has sent no data", async () => {
      mocks.incidentDataStops.mockResolvedValueOnce(new Map([["inc_1", new Date("2026-08-31T10:05:00.000Z")]]));
      const payload = (await (await route.GET(req("GET"))).json()) as { incidents: Array<Record<string, unknown>> };
      expect(payload.incidents[0]?.dataStopped).toEqual({ since: "2026-08-31T10:05:00.000Z" });
    });

    it("drops the raw rule relation instead of spreading it into the response", async () => {
      // The row carries a whole `rule` object; only its name, escalation
      // window and on-call list are part of this endpoint's contract.
      const res = await route.GET(req("GET"));
      const payload = (await res.json()) as { incidents: Array<Record<string, unknown>> };
      expect(payload.incidents[0]).not.toHaveProperty("rule");
    });

    it("narrows the acknowledging user to id/username/displayName", async () => {
      mocks.listAlertIncidents.mockResolvedValue([
        incidentRow({
          acknowledgedAt: new Date("2026-08-31T11:00:00.000Z"),
          acknowledgedBy: {
            id: "u_2",
            username: "sre",
            displayName: "SRE",
            // Fields a naive spread would leak:
            passwordHash: "$2b$10$hash",
            email: "sre@example.test",
            totpSecret: "JBSWY3DP",
          },
        }),
      ]);
      const res = await route.GET(req("GET"));
      const payload = (await res.json()) as {
        incidents: Array<{ acknowledgedAt: string; acknowledgedBy: Record<string, unknown> }>;
      };
      expect(payload.incidents[0]!.acknowledgedAt).toBe("2026-08-31T11:00:00.000Z");
      expect(payload.incidents[0]!.acknowledgedBy).toEqual({
        id: "u_2",
        username: "sre",
        displayName: "SRE",
      });
    });

    it("defaults escalationMinutes to 30 and onCallUserIds to [] for a fleet incident with no rule", async () => {
      mocks.listAlertIncidents.mockResolvedValue([incidentRow({ rule: null, serverId: null, serverName: null })]);
      const res = await route.GET(req("GET"));
      const payload = (await res.json()) as {
        incidents: Array<{ ruleName: null; escalationMinutes: number; onCallUserIds: string[] }>;
      };
      expect(payload.incidents[0]!.ruleName).toBeNull();
      expect(payload.incidents[0]!.escalationMinutes).toBe(30);
      expect(payload.incidents[0]!.onCallUserIds).toEqual([]);
    });

    it("hides a platform rule's delivery state and on-call users from a customer", async () => {
      // Raw mail/bot errors and the platform admins' ids describe the owner's setup, not the customer's.
      mocks.listAlertIncidents.mockResolvedValue([incidentRow({
        rule: { id: "rule_fleet", name: "fleet cpu", escalationMinutes: 15, onCallUserIds: ["u_admin"], teamId: null },
        pendingNotifyChannels: ["email"],
        lastNotifyError: "email: connect ECONNREFUSED 10.0.0.5:587",
        nextNotifyAt: new Date("2026-08-31T10:05:00.000Z"),
      })]);
      const res = await route.GET(req("GET"));
      const payload = (await res.json()) as { incidents: Array<Record<string, unknown>> };
      expect(payload.incidents[0]).toMatchObject({
        ruleName: "fleet cpu",
        pendingNotifyChannels: [],
        lastNotifyError: null,
        nextNotifyAt: null,
        onCallUserIds: [],
      });
    });

    it("returns an empty list rather than 404 when nothing is open", async () => {
      mocks.listAlertIncidents.mockResolvedValue([]);
      const res = await route.GET(req("GET"));
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ incidents: [], nextCursor: null });
    });
  });

  describe("POST — acknowledge", () => {
    it("acks by body id, passes the session, and audits the resulting status", async () => {
      const res = await route.POST(req("POST", { incidentId: "inc_1", openedAt }));
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        success: true,
        incident: { id: "inc_1", status: "ACKNOWLEDGED", teamId: "team_1" },
      });
      expect(mocks.acknowledgeAlertIncident).toHaveBeenCalledWith({
        incidentId: "inc_1", openedAt,
        userId: "u_1",
        session,
        onCallOnly: false,
      });
      expect(mocks.auditUserAction).toHaveBeenCalledWith(
        "u_1",
        "alert_incident.acknowledge",
        { incidentId: "inc_1", status: "ACKNOWLEDGED" },
        undefined,
        "team_1",
      );
    });

    it("rejects a missing incidentId", async () => {
      const res = await route.POST(req("POST", {}));
      expect(res.status).toBe(400);
      expect(mocks.acknowledgeAlertIncident).not.toHaveBeenCalled();
    });

    it("records the manual close for its opening once and leaves a retry out of the audit", async () => {
      const result = { id: "inc_1", status: "RESOLVED", createdAt: new Date(openedAt), teamId: "team_1" };
      mocks.resolveAlertIncidentManually
        .mockResolvedValueOnce({ ...result, closedByCaller: true })
        .mockResolvedValueOnce({ ...result, closedByCaller: false });
      const close = () => route.POST(req("POST", { incidentId: result.id, openedAt, action: "resolve" }));
      expect((await close()).status).toBe(200);
      expect((await close()).status).toBe(200);
      expect(mocks.auditUserAction).toHaveBeenCalledExactlyOnceWith(
        "u_1", "alert_incident.resolve", { incidentId: result.id, status: result.status, manual: true, openedAt }, undefined, result.teamId,
      );
    });

    it("rejects a blank incidentId", async () => {
      const res = await route.POST(req("POST", { incidentId: "   " }));
      expect(res.status).toBe(400);
      expect(mocks.acknowledgeAlertIncident).not.toHaveBeenCalled();
    });

    it("maps another team's incident to 404 and writes no audit entry", async () => {
      // The service answers NotFoundError rather than Forbidden so the ack
      // endpoint cannot be used to enumerate other tenants' incident ids.
      mocks.acknowledgeAlertIncident.mockRejectedValue(new NotFoundError("alert incident not found"));
      const res = await route.POST(req("POST", { incidentId: "inc_other_team", openedAt }));
      expect(res.status).toBe(404);
      expect(mocks.auditUserAction).not.toHaveBeenCalled();
    });

    it("records the acked id the service returned, not the one that was requested", async () => {
      mocks.acknowledgeAlertIncident.mockResolvedValue({ id: "inc_canonical", status: "RESOLVED", teamId: null });
      await route.POST(req("POST", { incidentId: "inc_1", openedAt }));
      expect(mocks.auditUserAction).toHaveBeenCalledWith(
        "u_1",
        "alert_incident.acknowledge",
        { incidentId: "inc_canonical", status: "RESOLVED" },
        undefined,
        null,
      );
    });
  });
});
