#!/usr/bin/env node
/**
 * Takes the current commit to main: `npm run ship`.
 *
 * It checks here what is quickly checked, pushes the commit to a branch of its own (gate/<commit>), waits for CI on it
 * and moves main to exactly that commit once everything is green. A commit that fails never reaches main, and main is
 * not checked a second time. What failed is printed with the reason as soon as its job ends.
 *
 *   npm run ship              check here for at most a minute and a half, then on GitHub, then main
 *   npm run ship -- --here    only what is checked here, to its end
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path/posix";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DOCUMENT, gateBranch, runsOnGate } from "./ci-scope.mjs";

const hereOnly = process.argv.includes("--here");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const fail = (message) => { console.error(`\nship: ${message}`); process.exit(1); };

/** GitHub does not answer every question at once: ten minutes of waiting are not lost to one that failed. */
async function gh(...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      if (attempt === 5 || (args.at(-1)?.endsWith("/logs") && String(error.stderr).includes("HTTP 404"))) throw error;
      await delay(attempt * 5_000);
    }
  }
}
const ask = async (path) => JSON.parse(await gh("api", path));

/** What this machine has not finished by then is left to GitHub, which checks everything anyway. */
const PATIENCE_MS = 100_000;

/** Ends the command with everything it started. */
function stop(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(-child.pid, "SIGTERM");
}

/**
 * Runs a command and resolves to whether it passed; shows what it printed when it did not. `blameless` tells from the
 * output that the machine failed, not the change.
 */
export function here(title, command, blameless = () => false) {
  const from = Date.now();
  return new Promise((resolve) => {
    const detached = process.platform !== "win32";
    // Pass Node arguments directly: even 143 test paths can exceed cmd.exe's 8191-character limit.
    const child = Array.isArray(command)
      ? spawn(process.execPath, command, { detached })
      : spawn(command, { shell: true, detached });
    let output = "", left = false;
    const patience = hereOnly ? undefined : setTimeout(() => { left = true; stop(child); }, PATIENCE_MS);
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => {
      clearTimeout(patience);
      left ||= code !== 0 && !hereOnly && blameless(output);
      const passed = left || code === 0;
      console.log(`  ${left ? "left  " : passed ? "ok    " : "FAILED"} ${title} (${Math.round((Date.now() - from) / 1000)} s${left ? ", GitHub checks it" : ""})`);
      if (!passed) console.log(output.trim().split(/\r?\n/).slice(-60).join("\n"));
      else for (const line of output.split("\n")) if (line.trimStart().startsWith("warning: ")) console.log(`         ${line.trim()}`);
      resolve(passed);
    });
  });
}

/** Vitest gives a worker one minute to start, and no setting changes that. */
const workerNeverStarted = (output) => /Timeout (waiting for worker|starting)/.test(output) && !/\bFAIL\b/.test(output);

/** The tests that were changed and those that stand beside a changed file, in its folder or in `__tests__` there. */
export function testsBeside(changed, tests) {
  const named = new Set(changed);
  const folders = new Set();
  for (const file of changed) {
    const folder = dirname(file);
    // A fixture in __tests__ can affect any sibling. A single test there runs on its own.
    if (folder.endsWith("/__tests__") && /\.test\.tsx?$/.test(file)) continue;
    folders.add(folder);
  }
  return tests.filter((file) => {
    const folder = dirname(file);
    return named.has(file) || folders.has(folder) || folders.has(folder.replace(/\/__tests__$/, ""));
  });
}

/**
 * All tests run on GitHub in four minutes; these find most mistakes in one. (Vitest's own `--changed` reads every module
 * first, which alone takes longer.)
 */
async function nearbyTests(changed) {
  const files = testsBeside(changed, git("ls-files", "*.test.ts", "*.test.tsx").split("\n").filter((file) => existsSync(file)));
  if (files.length === 0) return true;
  if (files.length > 150) {
    console.log(`  ${files.length} test files stand beside what changed: they run on GitHub`);
    return true;
  }
  const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  return here(`${files.length} test files beside what changed`, [vitest, "run", ...files, "--maxWorkers=75%"], workerNeverStarted);
}

/** The lines of a job's log that say why it failed. */
async function reasons(jobId, repository) {
  const log = (await gh("api", "--allow-escape-sequences", `repos/${repository}/actions/jobs/${jobId}/logs`))
    .split(/\r?\n/).map((line) => line.replace(/^\S+Z /, "").replace(/\u001b\[[0-9;]*m/g, ""));
  const told = log.filter((line) => /^\s*FAIL\s|##\[error\]|heap out of memory|^\s*\d+\) \[(chromium|firefox|webkit)\]|error TS\d+/.test(line));
  return [...new Set((told.length ? told : log.slice(-15)).map((line) => `    ${line.trim().slice(0, 240)}`))].slice(0, 25);
}

async function runsOf(repository, commit) {
  const { workflow_runs: runs } = await ask(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push`);
  return runsOnGate(runs, commit);
}

/**
 * The runs of a commit that ended without success before it was pushed (again). GitHub lists a new run some seconds after
 * the push, and until then the old one stands first: following that one would report the old failure once more.
 */
export const endedBadly = (runs) => new Set(runs.filter((run) => run.status === "completed" && run.conclusion !== "success").map((run) => run.id));
export const runToFollow = (runs, old) => runs.find((run) => !old.has(run.id));

async function findRun(repository, commit, old) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const run = runToFollow(await runsOf(repository, commit), old);
    if (run) return run;
    await delay(3_000);
  }
  return fail("GitHub started no CI run for this commit within three minutes.");
}

/** When no job has finished in a while, show where the longest-running step is spending its time. */
export function waitingFor(jobs, now) {
  const running = jobs.filter(job => job.status === "in_progress").map(job => {
    const step = job.steps?.find(entry => entry.status === "in_progress");
    const started = Date.parse(step?.started_at ?? job.started_at);
    return { name: step ? `${job.name} — ${step.name}` : job.name, seconds: Math.floor((now - started) / 1000) };
  });
  const longest = running.sort((a, b) => b.seconds - a.seconds)[0];
  if (!longest) return "waiting for GitHub to schedule or finish the run";
  const elapsed = longest.seconds >= 0 ? ` (${longest.seconds} s)` : "";
  return `${running.length} running, longest step: ${longest.name}${elapsed}`;
}

async function follow(repository, run) {
  console.log(`ship: on GitHub, ${run.html_url}`);
  const told = new Set();
  let lastReport = Date.now();
  for (;;) {
    const { jobs } = await ask(`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`);
    for (const job of jobs.filter((one) => one.status === "completed" && !told.has(one.id))) {
      told.add(job.id);
      if (job.conclusion === "skipped") continue;
      lastReport = Date.now();
      console.log(`  ${job.conclusion === "success" ? "ok    " : "FAILED"} ${job.name} (${Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000)} s)`);
      if (job.conclusion !== "success") {
        const lines = await reasons(job.id, repository).catch(() => [`    Log unavailable. See ${job.html_url}`]);
        for (const line of lines) console.log(line);
      }
    }
    const { status, conclusion } = await ask(`repos/${repository}/actions/runs/${run.id}`);
    if (status === "completed") return conclusion;
    if (Date.now() - lastReport >= 120_000) {
      lastReport = Date.now();
      console.log(`  still  ${waitingFor(jobs, lastReport)}`);
    }
    await delay(10_000);
  }
}

/** Tests that needed a second try do not stop a change, but each is a lead: they are listed at the end. */
async function secondTries(repository, commit) {
  const { check_runs: checks } = await ask(`repos/${repository}/commits/${commit}/check-runs?per_page=100`);
  const notes = [];
  for (const check of checks.filter((one) => one.output.annotations_count > 0)) notes.push(...await ask(`repos/${repository}/check-runs/${check.id}/annotations`));
  return notes.map((note) => note.message).filter((message) => message.startsWith("Passed only on the second try"));
}

async function main() {
  if (git("status", "--porcelain")) fail("commit or remove your changes first.");
  git("fetch", "--quiet", "origin", "main");
  const commit = git("rev-parse", "HEAD"), base = git("rev-parse", "origin/main");
  if (commit === base) fail("main is at this commit already.");
  if (git("merge-base", "HEAD", "origin/main") !== base) fail("main has moved on: rebase onto origin/main first.");

  const changed = git("diff", "--name-only", "--no-renames", "origin/main...HEAD").split("\n").filter(Boolean);
  console.log("ship: on this machine");
  const results = await Promise.all([
    here("rules and generated files", "npm run -s check:static"),
    ...(changed.every((file) => DOCUMENT.test(file)) ? [] : [
      here("types", "npm run -s typecheck -- --incremental --tsBuildInfoFile .cache/ship.tsbuildinfo"),
      here("lint", "npx eslint --max-warnings=0 --cache --cache-strategy content --cache-location .cache/eslint/"),
      nearbyTests(changed),
    ]),
  ]);
  if (!results.every(Boolean)) fail("nothing was pushed.");
  if (hereOnly) process.exit(0);

  const repository = JSON.parse(await gh("repo", "view", "--json", "nameWithOwner")).nameWithOwner;
  const branch = gateBranch(commit);
  const old = endedBadly(await runsOf(repository, commit));
  git("push", "--quiet", "--force", "origin", `${commit}:refs/heads/${branch}`);
  const conclusion = await follow(repository, await findRun(repository, commit, old));
  if (conclusion !== "success") {
    git("push", "--quiet", "origin", "--delete", branch);
    fail(`CI ended with "${conclusion}". main is unchanged; fix it, commit and ship again.`);
  }
  try {
    git("push", "--quiet", "origin", `${commit}:refs/heads/main`);
  } catch {
    git("fetch", "--quiet", "origin", "main");
    if (git("merge-base", commit, "origin/main") === commit) fail("main has this commit already, together with a later one.");
    fail(`GitHub did not move main, although CI is green. If somebody was faster, rebase onto origin/main and ship again. The commit is on ${branch}.`);
  }
  git("push", "--quiet", "origin", "--delete", branch);
  console.log(`\nship: main is at ${commit.slice(0, 12)}.`);
  for (const message of await secondTries(repository, commit)) console.log(`  look at this: ${message}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => fail(`${String(error.stderr || error.message).trim().split("\n")[0]}\nIf GitHub or the network was away, run it again: it goes on with the same CI run.`));
}
