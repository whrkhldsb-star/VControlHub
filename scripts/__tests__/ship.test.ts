// @vitest-environment node
import { describe, expect, it } from "vitest";

import { endedBadly, runToFollow, testsBeside } from "../ship.mjs";

const run = (id: number, status: string, conclusion: string | null = null) => ({ id, status, conclusion });

describe("shipping a commit", () => {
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
});
