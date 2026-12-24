#!/usr/bin/env tsx
/**
 * Architecture ratchet: measures layering, cycle, hygiene, size, duplication and
 * legacy-pattern metrics (scripts/arch/measure.ts) and fails when any of them is
 * worse than scripts/arch-check-baseline.json, or better without the baseline
 * having been lowered. AGENTS.md explains the rule behind every metric.
 *
 * Usage:
 *   npm run arch:check                       # gate (part of `npm run ci:local`)
 *   npm run arch:check:baseline              # record improvements in the baseline
 *   npm run arch:check -- --verbose          # list every item behind every metric
 *   npm run arch:check -- --json             # print the measurements as JSON, no gate
 *   ... --write-baseline --allow-regression  # raise the baseline: owner sign-off only
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { measure, scanRepository } from "./arch/measure";
import { compareToBaseline, formatTable, toBaseline, type Baseline, type Delta, type Metric } from "./arch/ratchet";

const MAX_LISTED = 25;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function list(title: string, deltas: readonly Delta[]): void {
  console.error(title);
  for (const delta of deltas.slice(0, MAX_LISTED)) console.error(`  - ${delta.metric}: ${delta.message}`);
  if (deltas.length > MAX_LISTED) console.error(`  ... and ${deltas.length - MAX_LISTED} more (see --verbose)`);
}

function printItems(metrics: readonly Metric[]): void {
  for (const metric of metrics) {
    console.log(`\n${metric.id} = ${metric.value} (${metric.title})`);
    for (const [item, value] of Object.entries(metric.items).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      console.log(`  ${String(value).padStart(5)}  ${item}`);
    }
    for (const line of metric.diagnostics ?? []) console.log(`  ${line}`);
  }
}

function main(): number {
  const root = process.cwd();
  const baselinePath = resolve(root, option("--baseline") ?? join("scripts", "arch-check-baseline.json"));
  const started = Date.now();
  const { files, allPaths, toolComments } = scanRepository(root);
  const metrics = measure(files, allPaths, toolComments);

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(toBaseline(metrics).metrics, null, 2));
    return 0;
  }

  const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline) : null;
  const comparison = baseline ? compareToBaseline(metrics, baseline) : null;
  console.log(`arch:check: ${files.length} production files measured in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(formatTable(metrics, baseline).join("\n"));
  if (process.argv.includes("--verbose")) printItems(metrics);
  for (const warning of metrics.flatMap((metric) => metric.warnings ?? [])) console.log(`warning: ${warning}`);

  if (process.argv.includes("--write-baseline")) {
    if (comparison && comparison.regressions.length > 0 && !process.argv.includes("--allow-regression")) {
      list(`\nRefusing to raise the baseline over ${comparison.regressions.length} regression(s):`, comparison.regressions);
      console.error("Fix them instead. Raising a number needs owner sign-off and --allow-regression (see AGENTS.md).");
      return 1;
    }
    writeFileSync(baselinePath, `${JSON.stringify(toBaseline(metrics), null, 2)}\n`);
    console.log(`\nBaseline written to ${baselinePath}. Commit it together with the change that moved the numbers.`);
    return 0;
  }

  if (!baseline || !comparison) {
    console.error(`\nNo baseline at ${baselinePath}. Create it with \`npm run arch:check:baseline\`.`);
    return 1;
  }
  if (comparison.regressions.length > 0) {
    list(`\narch:check failed: ${comparison.regressions.length} regression(s) against the baseline:`, comparison.regressions);
    console.error("Each metric may only go down; AGENTS.md explains the rule behind each one. Fix the code, not the baseline.");
    return 1;
  }
  if (comparison.unbaselined.length > 0 || comparison.improvements.length > 0) {
    if (comparison.unbaselined.length > 0) console.error(`\nMetrics missing from the baseline: ${comparison.unbaselined.join(", ")}`);
    if (comparison.improvements.length > 0) list(`\nThe baseline is stale: ${comparison.improvements.length} improvement(s) are not recorded:`, comparison.improvements);
    console.error("Run `npm run arch:check:baseline` and commit scripts/arch-check-baseline.json with this change.");
    return 1;
  }
  console.log(`\narch:check ok: ${metrics.length} metrics at their baseline.`);
  return 0;
}

process.exitCode = main();
