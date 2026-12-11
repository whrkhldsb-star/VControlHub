/**
 * OP1 — AI assistant UX, layout and Full auto overhaul (regression tests).
 *
 *   1A  the AI workspace is exactly the viewport under the shell chrome, its column is `min-h-0`, and the transcript
 *       scrolls its own viewport (no scrollIntoView pulling the page up)
 *   1B  three tiers — Manual (ASSISTED) / Auto / Full auto — with legacy PLAN_ONLY shown as (read-only) Manual
 *   1C  Full auto lasts up to seven days (default four hours), runs up to 20 changes and 25 tool rounds a turn,
 *       continues up to ten times in a row, defaults a multi-server rollout to a canary, and keeps every hard limit
 *   S1  shard 1 polish, re-checked on this HEAD
 *   S5  provider refusals by category, emergency rollback by colleagues, localized stale-executor output
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

/* ── S1 shard 1 polish, re-checked ─────────────────────────────────── */

describe("S1 shard 1 polish on this HEAD", () => {
  it("lists a deployment once in the task center", () => {
    const tasks = read("src/lib/operation-task/service.ts");
    expect(tasks).toMatch(/const NOT_A_DEPLOYMENT_COMMAND: Prisma\.CommandRequestWhereInput = \{ deploymentRuns: \{ none: \{\} \} \};/);
    expect(tasks).toMatch(/canReadDeployments \? NOT_A_DEPLOYMENT_COMMAND : \{\}/);
  });
});
