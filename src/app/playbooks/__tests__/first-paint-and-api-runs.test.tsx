import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A playbook's run history reaches the browser three ways: painted by the page, read again from
 * GET /api/playbooks/[id]/runs, and prepended to by the answer of a run or dry-run request. All three are run
 * here over the same stored runs: a row built in one place only comes out the same from each.
 */
const mocks = vi.hoisted(() => ({
  session: { userId: "u1", username: "alice", roles: [], permissions: ["playbook:read", "playbook:run"], currentTeamId: "team_1", mustChangePassword: false },
  listRecentPlaybookRunsForPlaybooks: vi.fn(),
  listPlaybookRuns: vi.fn(),
  runPlaybook: vi.fn(),
}));

vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: vi.fn(async () => mocks.session) }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: vi.fn(async () => ({ session: mocks.session })) }));
vi.mock("@/lib/playbook/service", () => ({
  listPlaybooks: vi.fn(async () => [{
    id: "pb_1", name: "Nightly", description: null, triggerType: "cron", triggerConfig: { expression: "0 3 * * *" }, steps: [],
    chainRetry: 0, enabled: true, nextRunAt: null, lastTriggeredAt: null, ownerActive: true, createdAt: new Date("2026-01-01T00:00:00Z"),
  }]),
  getPlaybook: vi.fn(async () => null),
  listRecentPlaybookRunsForPlaybooks: mocks.listRecentPlaybookRunsForPlaybooks,
  listPlaybookRuns: mocks.listPlaybookRuns,
  runPlaybook: mocks.runPlaybook,
}));
vi.mock("@/lib/server/service", () => ({ listServerProfiles: vi.fn(async () => []) }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "vps-locale" ? { value: "en" } : undefined) }),
}));
vi.mock("../playbook-list-client", () => ({ PlaybookListClient: () => null }));

import { POST as dryRun } from "@/app/api/playbooks/[id]/dry-run/route";
import { POST as run } from "@/app/api/playbooks/[id]/run/route";
import { GET as listRuns } from "@/app/api/playbooks/[id]/runs/route";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { PlaybookRunDto } from "@/lib/playbook/run-dto";
import type { PlaybookRunRecord } from "@/lib/playbook/types";
import PlaybooksPage from "../page";
import { PlaybookRunHistory } from "../playbook-card";

const stored = (id: string, over: Partial<PlaybookRunRecord> = {}): PlaybookRunRecord => ({
  id,
  playbookId: "pb_1",
  status: "completed",
  dryRun: false,
  triggerContext: { type: "cron", expression: "0 3 * * *", scheduledFor: "2026-01-02T03:00:00.000Z" },
  triggerKey: `cron:pb_1:${id}`,
  stepPlan: [{ stepId: "restart", name: "Restart cache", targets: ["Cache 1"] }],
  stepResults: [{
    stepId: "restart", status: "ok", startedAt: "2026-01-02T03:00:01.000Z", completedAt: "2026-01-02T03:00:09.000Z",
    summary: "command request cmd_1 completed", summaryCode: "command_completed", commandRequestId: "cmd_1", attempt: 0,
  }],
  errorMessage: null,
  startedAt: new Date("2026-01-02T03:00:00Z"),
  completedAt: new Date("2026-01-02T03:00:10Z"),
  createdById: "u1",
  createdAt: new Date("2026-01-02T03:00:00Z"),
  updatedAt: new Date("2026-01-02T03:00:10Z"),
  ...over,
});

const params = Promise.resolve({ id: "pb_1" });
const request = (path: string, method = "GET") => new Request(`http://local/api/playbooks/pb_1/${path}`, { method });

async function paintedRuns() {
  const page = await PlaybooksPage({});
  return (page.props.children[0].props as { runsByPlaybook: Record<string, PlaybookRunDto[]> }).runsByPlaybook;
}

describe("playbook run rows of the first paint and of the API", () => {
  const history = [
    stored("run_2", { status: "running", completedAt: null, triggerContext: { source: "manual", at: "2026-01-03T00:00:00.000Z", userId: "u1" }, triggerKey: null }),
    stored("run_1"),
  ];

  beforeEach(() => {
    mocks.listRecentPlaybookRunsForPlaybooks.mockReset().mockResolvedValue({ pb_1: history });
    mocks.listPlaybookRuns.mockReset().mockResolvedValue(history);
    mocks.runPlaybook.mockReset().mockResolvedValue(history[0]);
  });

  it("are the same rows from the page, from the runs API and from a run request", async () => {
    const painted = (await paintedRuns()).pb_1!;
    const reloaded = (await (await listRuns(request("runs"), { params })).json()) as { runs: unknown[] };
    const started = (await (await run(request("run", "POST"), { params })).json()) as { run: unknown };
    const rehearsed = (await (await dryRun(request("dry-run", "POST"), { params })).json()) as { run: unknown };

    // What crosses to the browser is already JSON: a response body and the page's props are one value.
    expect(painted).toEqual(JSON.parse(JSON.stringify(painted)));
    expect(reloaded.runs).toEqual(painted);
    expect(started.run).toEqual(painted[0]);
    expect(rehearsed.run).toEqual(painted[0]);
    expect(mocks.listRecentPlaybookRunsForPlaybooks).toHaveBeenCalledWith(["pb_1"], mocks.session, 5);
    expect(mocks.listPlaybookRuns).toHaveBeenCalledWith("pb_1", mocks.session);
  });

  it("carry exactly the fields of a stored run, with its times as text", async () => {
    const [row] = (await paintedRuns()).pb_1!;

    // API tokens read run history too: a field leaves it, or joins it, on purpose.
    expect(Object.keys(row!).sort()).toEqual([
      "completedAt", "createdAt", "createdById", "dryRun", "errorMessage", "id", "playbookId", "startedAt", "status",
      "stepPlan", "stepResults", "triggerContext", "triggerKey", "updatedAt",
    ]);
    expect(row).toMatchObject({
      startedAt: "2026-01-02T03:00:00.000Z", completedAt: null,
      createdAt: "2026-01-02T03:00:00.000Z", updatedAt: "2026-01-02T03:00:10.000Z",
      triggerContext: { source: "manual", at: "2026-01-03T00:00:00.000Z", userId: "u1" },
    });
  });

  it("give the history what it shows of a run, whichever way the row arrived", async () => {
    const user = userEvent.setup();
    const painted = (await paintedRuns()).pb_1!;
    const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
    renderWithI18n(<PlaybookRunHistory runs={painted} t={t} canReadCommands />, { locale: "en" });
    await user.click(screen.getByText(/playbooksPage\.runHistory /));

    // What started each run is read from its trigger context: the row carries no second copy of it.
    expect(screen.getByText("playbooksPage.runSource.manual")).toBeInTheDocument();
    expect(screen.getByText("playbooksPage.runSource.cron")).toBeInTheDocument();
    expect(screen.getAllByRole("link")[0]).toHaveAttribute("href", "/requests?requestId=cmd_1");
  });
});
