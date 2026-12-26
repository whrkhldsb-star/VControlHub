// @vitest-environment node
import { describe, expect, it } from "vitest";

import { gateBranch, runsOnGate } from "../ci-scope.mjs";
import { endedBadly, here, runToFollow, testsBeside, waitingFor } from "../ship.mjs";

const run = (id: number, status: string, conclusion: string | null = null) => ({ id, status, conclusion });

describe("shipping a commit", () => {
  it("follows only pushes to the gate for the exact commit, even when main has a newer green run", () => {
    const sha = "0123456789abcdef".repeat(2) + "01234567";
    expect(gateBranch(sha)).toBe("gate/0123456789ab");
    const gate = { ...run(1, "in_progress"), head_sha: sha, head_branch: gateBranch(sha), event: "push" };
    const other = { ...gate, ...run(2, "completed", "success") };
    expect(runsOnGate([
      { ...other, head_branch: "main" }, { ...other, head_branch: "gate/0123456789abc" },
      { ...other, event: "workflow_dispatch" }, { ...other, head_sha: sha.slice(0, -1) + "f" }, gate,
    ], sha)).toEqual([gate]);
  });

  it("reports the active step's elapsed time independently of earlier setup and completed jobs", () => {
    const now = Date.parse("2026-12-26T00:10:00Z");
    const job = { status: "in_progress", started_at: "2026-12-26T00:00:00Z" };
    const step = { status: "in_progress", started_at: "2026-12-26T00:03:00Z", name: "Install the browser" };
    const jobs = [
      { ...job, name: "checks", status: "completed" },
      { ...job, name: "build", started_at: "2026-12-26T00:08:36Z" },
      { ...job, name: "pages, webkit", steps: [{ ...step, status: "completed", name: "setup" }, step] },
    ];
    expect(waitingFor(jobs, now)).toBe("2 running, longest step: pages, webkit — Install the browser (420 s)");
    expect(waitingFor([], now)).toMatch(/waiting for GitHub/);
  });

  it("does not follow the run that failed before the commit was pushed again", () => {
    const failed = run(1, "completed", "failure");
    const old = endedBadly([failed]);
    expect(runToFollow([failed], old)).toBeUndefined();
    expect(runToFollow([run(2, "queued"), failed], old)?.id).toBe(2);
  });

  it("goes on with a run that is still going, or that has passed", () => {
    for (const known of [run(1, "in_progress"), run(1, "completed", "success")]) expect(runToFollow([known], endedBadly([known]))).toBe(known);
  });

  it("runs the tests that changed and those beside a changed file", () => {
    const tests = ["src/lib/a/__tests__/one.test.ts", "src/lib/a/two.test.ts", "src/lib/a/deeper/__tests__/three.test.ts", "src/lib/b/__tests__/four.test.ts"];
    expect(testsBeside(["src/lib/a/service.ts"], tests)).toEqual(tests.slice(0, 2));
    expect(testsBeside(["src/lib/b/__tests__/four.test.ts"], tests)).toEqual([tests[3]]);
  });

  it("runs siblings of a changed fixture but keeps a single changed test focused", () => {
    const tests = ["src/a/__tests__/one.test.ts", "src/a/__tests__/two.test.tsx", "src/b/__tests__/three.test.ts"];
    expect(testsBeside(["src/a/__tests__/fixture.tsx"], tests)).toEqual(tests.slice(0, 2));
    expect(testsBeside([tests[1]!], tests)).toEqual([tests[1]]);
  });

  it("passes long lists of file names to Node intact beyond the Windows shell limit", async () => {
    const files = Array.from({ length: 143 }, (_, i) => `src/lib/storage/__tests__/copy and move files on remote storage ${i}.test.ts`);
    expect(files.join(" ").length).toBeGreaterThan(8191);
    const check = `require("node:assert/strict").deepEqual(process.argv.slice(1), ${JSON.stringify(files)})`;
    expect(await here("check argument list", ["-e", check, ...files])).toBe(true);
  });
});
