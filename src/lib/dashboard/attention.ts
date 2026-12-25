/**
 * The checks at the top of the dashboard: what is waiting for this account right now. Pure, so the rules are
 * tested without React or the database; the dashboard gathers the inputs, each behind the permission of the
 * page that deals with it.
 */

export type AttentionKind = "offline" | "unmanageable" | "unchecked" | "alerts" | "failedTasks" | "approvals";

/** How many servers a row names before it says how many more there are. */
export const NAMED_SERVERS = 3;

export type AttentionCheck = {
  kind: AttentionKind;
  /** How many are waiting; 0 when the check found nothing. */
  count: number;
  /** The check stopped looking before the end: there are at least `count`, and the page at `href` lists them all. */
  atLeast?: boolean;
  /** The most recent of them, as its own page names it; null when there is none. */
  latest: string | null;
  /** The page where they are dealt with. */
  href: string;
  /** "danger" for something broken now (an alert firing, a task that failed), "warning" for something waiting on a person. */
  tone: "danger" | "warning";
  /** Server rows: the first few of them by name, newest server first. */
  names?: string[];
  /** Server rows with a single server: when it last answered, as the page shows the time. */
  since?: string | null;
  /** The offline row: enabled servers without a current result, for which "every server answers" would not be true. */
  withoutResult?: number;
  /** Every open alert is about a server a server row already names: the row stays, the heading counts the matter once. */
  sameMatter?: boolean;
};

/** A failed task stops being news after a day: the task centre keeps it, the dashboard stops asking for it. */
export const FAILED_TASK_WINDOW_MS = 24 * 60 * 60 * 1000;

type Summary = Pick<AttentionCheck, "count" | "latest" | "atLeast">;

/** An enabled server that is not known to be online (`fleetStateOf`), newest first; `waiting`: unchecked, and its first result is due. */
export type ServerNotOnline = { id: string; name: string; state: "offline" | "unmanageable" | "unchecked"; waiting?: boolean; lastAnsweredAt: string | null };

export type AttentionInput = {
  /** The enabled servers not known to be online; null when the account cannot read servers. */
  servers?: ReadonlyArray<ServerNotOnline> | null;
  /** Open (not yet acknowledged) alert incidents, newest first; null when the account does not manage alerts. The page
   * of the newest one, and the server of each (null for an alert about no server), when known. */
  openIncidents: (Summary & { href?: string; serverIds?: ReadonlyArray<string | null> }) | ReadonlyArray<{ title: string }> | null;
  /** Failed tasks of any age; null when the account cannot read the task centre. */
  failedTasks: Summary | ReadonlyArray<{ title: string; updatedAt: string | Date }> | null;
  /** Commands waiting for approval, newest first; null when the account cannot approve. */
  pendingApprovals: Summary | ReadonlyArray<{ title: string }> | null;
  now: Date;
};

/**
 * One check per kind the account can see, in a fixed order, found or not: the block shows the same rows every
 * time, and an empty block means the account can see none of them.
 */
export function buildAttentionChecks(input: AttentionInput): AttentionCheck[] {
  const checks: AttentionCheck[] = [];
  const down = new Set<string>();
  if (input.servers) {
    const withoutResult = input.servers.filter((server) => server.state === "unchecked").length;
    for (const kind of ["offline", "unmanageable", "unchecked"] as const) {
      const servers = input.servers.filter((server) => server.state === kind && !server.waiting);
      // A row of its own only while there is one: results stopped coming, for one server or (the sampler) for all.
      if (kind === "unchecked" && !servers.length) continue;
      if (kind !== "unchecked") for (const server of servers) down.add(server.id);
      checks.push({
        kind,
        count: servers.length,
        latest: null,
        names: servers.slice(0, NAMED_SERVERS).map((server) => server.name),
        since: servers.length === 1 ? servers[0]!.lastAnsweredAt : null,
        href: `/servers?status=${kind}`,
        tone: kind === "offline" ? "danger" : "warning",
        ...(kind === "offline" && withoutResult ? { withoutResult } : {}),
      });
    }
  }
  if (input.openIncidents) {
    const { href, serverIds, ...summary } = "count" in input.openIncidents ? input.openIncidents
      : { count: input.openIncidents.length, latest: input.openIncidents[0]?.title ?? null, href: undefined, serverIds: undefined };
    // Every open alert is about a server named above (a server that stopped answering raises one): one matter.
    const sameMatter = Boolean(serverIds?.length) && serverIds!.length === summary.count && serverIds!.every((id) => id !== null && down.has(id));
    checks.push({
      kind: "alerts",
      ...summary,
      // The alert the row names, as its notification links to it; the list's top when there is none.
      href: href ?? "/alert-rules#incidents",
      tone: "danger",
      ...(sameMatter ? { sameMatter } : {}),
    });
  }
  if (input.failedTasks) {
    const since = input.now.getTime() - FAILED_TASK_WINDOW_MS;
    const recent = "count" in input.failedTasks ? [] : input.failedTasks
      .map((task) => ({ title: task.title, at: new Date(task.updatedAt).getTime() }))
      .filter((task) => task.at >= since)
      .sort((a, b) => b.at - a.at);
    checks.push({
      kind: "failedTasks",
      ...("count" in input.failedTasks ? input.failedTasks : { count: recent.length, latest: recent[0]?.title ?? null }),
      href: "/operation-tasks?status=failed",
      tone: "danger",
    });
  }
  if (input.pendingApprovals) {
    checks.push({
      kind: "approvals",
      ...("count" in input.pendingApprovals ? input.pendingApprovals : { count: input.pendingApprovals.length, latest: input.pendingApprovals[0]?.title ?? null }),
      href: "/requests",
      tone: "warning",
    });
  }
  return checks;
}

/** How many matters the checks found: alerts about servers a server row already names are the same matter. */
export function countAttention(checks: ReadonlyArray<AttentionCheck>): number {
  return checks.filter((check) => check.count > 0 && !check.sameMatter).length;
}

/** The tone of the block: the worst one found, or null when nothing was. */
export function attentionTone(checks: ReadonlyArray<AttentionCheck>): AttentionCheck["tone"] | null {
  const found = checks.filter((check) => check.count > 0);
  if (found.some((check) => check.tone === "danger")) return "danger";
  return found.length > 0 ? "warning" : null;
}
