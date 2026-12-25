import { describe, expect, it } from "vitest";

import { attentionTone, buildAttentionChecks, countAttention, FAILED_TASK_WINDOW_MS } from "../attention";

const now = new Date("2026-11-13T12:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe("buildAttentionChecks", () => {
  it("has one row per check the account can see, in a fixed order, found or not", () => {
    const checks = buildAttentionChecks({ openIncidents: [], failedTasks: [], pendingApprovals: [], now });
    expect(checks.map((check) => [check.kind, check.count, check.latest])).toEqual([
      ["alerts", 0, null],
      ["failedTasks", 0, null],
      ["approvals", 0, null],
    ]);
    expect(countAttention(checks)).toBe(0);
    expect(attentionTone(checks)).toBeNull();
  });

  it("leaves out what the account cannot see, rather than reporting it as clear", () => {
    // A clear row would say "no alert is waiting" to an account that cannot know.
    const checks = buildAttentionChecks({ openIncidents: null, failedTasks: [], pendingApprovals: null, now });
    expect(checks.map((check) => check.kind)).toEqual(["failedTasks"]);
    expect(buildAttentionChecks({ openIncidents: null, failedTasks: null, pendingApprovals: null, now })).toEqual([]);
  });

  it("counts open incidents and names the newest, which the caller passes first", () => {
    const checks = buildAttentionChecks({
      openIncidents: [{ title: "web-01 CPU 使用率 ≥ 90%" }, { title: "db-02 离线" }],
      failedTasks: null,
      pendingApprovals: null,
      now,
    });
    expect(checks[0]).toEqual({ kind: "alerts", count: 2, latest: "web-01 CPU 使用率 ≥ 90%", href: "/alert-rules#incidents", tone: "danger" });
  });

  it("counts the tasks that failed in the last day only, and names the newest of them", () => {
    const checks = buildAttentionChecks({
      openIncidents: null,
      failedTasks: [
        { title: "备份 db-02", updatedAt: ago(2 * 60 * 60 * 1000) },
        { title: "last week's sync", updatedAt: ago(7 * FAILED_TASK_WINDOW_MS) },
        { title: "部署 nginx", updatedAt: ago(10 * 60 * 1000) },
        { title: "just inside the day", updatedAt: new Date(now.getTime() - FAILED_TASK_WINDOW_MS) },
      ],
      pendingApprovals: null,
      now,
    });
    expect(checks[0]).toMatchObject({ kind: "failedTasks", count: 3, latest: "部署 nginx", href: "/operation-tasks?status=failed" });
  });

  it("takes the worst tone found: a failure outweighs a wait", () => {
    const waiting = buildAttentionChecks({ openIncidents: [], failedTasks: [], pendingApprovals: [{ title: "重启 nginx" }], now });
    expect(countAttention(waiting)).toBe(1);
    expect(attentionTone(waiting)).toBe("warning");
    const both = buildAttentionChecks({ openIncidents: [{ title: "db-02 离线" }], failedTasks: [], pendingApprovals: [{ title: "重启 nginx" }], now });
    expect(countAttention(both)).toBe(2);
    expect(attentionTone(both)).toBe("danger");
  });
});

describe("servers that do not answer or cannot be managed", () => {
  const down = [
    { id: "a", name: "r3-down", state: "offline" as const, lastAnsweredAt: "2026/11/13 09:40" },
    { id: "b", name: "r4-db", state: "offline" as const, lastAnsweredAt: null },
    { id: "c", name: "r5-web", state: "offline" as const, lastAnsweredAt: null },
    { id: "d", name: "r6-cache", state: "offline" as const, lastAnsweredAt: null },
    { id: "e", name: "r7-new", state: "unmanageable" as const, lastAnsweredAt: "2026/11/13 11:00" },
  ];

  it("leads with one row for each, naming the first few and, for a single one, since when", () => {
    const checks = buildAttentionChecks({ servers: down, openIncidents: null, failedTasks: null, pendingApprovals: null, now });
    expect(checks).toEqual([
      { kind: "offline", count: 4, latest: null, names: ["r3-down", "r4-db", "r5-web"], since: null, href: "/servers?status=offline", tone: "danger" },
      { kind: "unmanageable", count: 1, latest: null, names: ["r7-new"], since: "2026/11/13 11:00", href: "/servers?status=unmanageable", tone: "warning" },
    ]);
    expect(countAttention(checks)).toBe(2);
    expect(buildAttentionChecks({ servers: [], openIncidents: null, failedTasks: null, pendingApprovals: null, now }).map((check) => check.count)).toEqual([0, 0]);
  });

  it("counts an open alert about a server already named as the same matter, and any other alert as its own", () => {
    const incidents = (serverIds: (string | null)[]) => ({ count: serverIds.length, latest: "r3-down 服务器离线", href: "/alert-rules?incident=i1", serverIds });
    const same = buildAttentionChecks({ servers: down, openIncidents: incidents(["a", "b", "a"]), failedTasks: null, pendingApprovals: null, now });
    expect(same[2]).toMatchObject({ kind: "alerts", count: 3, sameMatter: true, href: "/alert-rules?incident=i1" });
    expect(countAttention(same)).toBe(2);
    for (const other of [["a", "z"], ["a", null]]) {
      const checks = buildAttentionChecks({ servers: down, openIncidents: incidents(other), failedTasks: null, pendingApprovals: null, now });
      expect(checks[2]?.sameMatter).toBeUndefined();
      expect(countAttention(checks)).toBe(3);
    }
  });

  it("does not say that every server answers while some have no result, and names those whose result is overdue", () => {
    const unchecked = (id: string, waiting: boolean) => ({ id, name: id, state: "unchecked" as const, waiting, lastAnsweredAt: "2026/11/13 09:00" });
    const added = buildAttentionChecks({ servers: [unchecked("new", true)], openIncidents: null, failedTasks: null, pendingApprovals: null, now });
    expect(added.map(({ kind, count, withoutResult }) => [kind, count, withoutResult])).toEqual([["offline", 0, 1], ["unmanageable", 0, undefined]]);
    expect(countAttention(added)).toBe(0);
    // Results stopped coming: for all of them when the sampler stands still.
    const silent = buildAttentionChecks({ servers: [unchecked("web", false), unchecked("db", false), unchecked("new", true)], openIncidents: null, failedTasks: null, pendingApprovals: null, now });
    expect(silent[0]).toMatchObject({ kind: "offline", count: 0, withoutResult: 3 });
    expect(silent[2]).toEqual({ kind: "unchecked", count: 2, latest: null, names: ["web", "db"], since: null, href: "/servers?status=unchecked", tone: "warning" });
    expect(attentionTone(silent)).toBe("warning");
  });

  it("leads the alert row to the alert it names", () => {
    const [alerts] = buildAttentionChecks({ openIncidents: { count: 1, latest: "x", href: "/alert-rules?incident=i9" }, failedTasks: null, pendingApprovals: null, now });
    expect(alerts?.href).toBe("/alert-rules?incident=i9");
  });
});
