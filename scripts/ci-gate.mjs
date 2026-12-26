/**
 * The last word of a CI run, the job "CI" that main waits for: has every job passed that this commit needed?
 *
 * Missing results and skipped required jobs both fail the gate. A skipped job is fine only outside the declared scope.
 */
import { pathToFileURL } from "node:url";
import { browserJobs } from "./ci-scope.mjs";

const flags = ["run", "code", "agent", "image", "packages", "full", "nightly"];

/** A partial set of outputs must never silently shrink the job matrix. */
function requiredJobs(outputs) {
  if (flags.some(key => !["true", "false"].includes(outputs?.[key]))) return null;
  const { run, code, agent, image, packages, full, nightly } = Object.fromEntries(flags.map(key => [key, outputs[key] === "true"]));
  if (!run && (code || agent || image || packages || full || nightly)) return null;
  if (nightly && !full || full && !(code && agent && image && packages)) return null;
  if (outputs.browsers !== JSON.stringify(code ? browserJobs({ full, nightly }) : [])) return null;
  const required = ["scope"];
  if (run) required.push("checks", "unit-tests");
  if (code) required.push("build", "browser");
  if (code || agent) required.push("pg-integration");
  if (agent) required.push("go-agent");
  if (image) required.push("docker");
  if (full) required.push("windows", "unit-tests-windows", "dast-baseline");
  if (nightly) required.push("coverage", "turbopack-smoke", "known-vulnerabilities");
  return required;
}

/**
 * @param {Record<string, { result: string; outputs?: Record<string, string> }>} needs what GitHub gives as `toJSON(needs)`
 * @returns {string[]} the jobs that did not pass
 */
export function notPassed(needs) {
  const required = requiredJobs(needs.scope?.outputs);
  const failed = new Set((required ?? ["scope"]).filter(job => needs[job]?.result !== "success"));
  for (const [job, { result }] of Object.entries(needs)) {
    if (result !== "success" && result !== "skipped") failed.add(job);
  }
  if (!required) failed.add("scope, which did not say what this commit needs");
  return [...failed];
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
