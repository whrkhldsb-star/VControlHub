/**
 * The last word of a CI run, the job "CI" that main waits for: has every job passed that this commit needed?
 *
 * A job that was left out counts as passed, but only when scripts/ci-scope.mjs has said what the commit needs. When that
 * script does not get as far, GitHub leaves every job out, and the run would be green with nothing checked.
 */
import { pathToFileURL } from "node:url";

/**
 * @param {Record<string, { result: string; outputs?: Record<string, string> }>} needs what GitHub gives as `toJSON(needs)`
 * @returns {string[]} the jobs that did not pass
 */
export function notPassed(needs) {
  const run = needs.scope.outputs?.run;
  const must = run === "true" ? ["scope", "checks", "unit-tests"] : ["scope"];
  const failed = Object.entries(needs).filter(([job, { result }]) => result !== "success" && (must.includes(job) || result !== "skipped")).map(([job]) => job);
  return run === "true" || run === "false" ? failed : ["scope, which did not say what this commit needs", ...failed];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const needs = JSON.parse(process.env.RESULTS);
  for (const [job, { result }] of Object.entries(needs)) console.log(result.padEnd(10), job);
  const failed = notPassed(needs);
  if (failed.length) {
    console.log(`::error::Not passed: ${failed.join(", ")}`);
    process.exit(1);
  }
}
