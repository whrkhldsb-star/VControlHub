#!/usr/bin/env node
/**
 * Decides what a CI run has to check, and prints it as job outputs (`node scripts/ci-scope.mjs >> "$GITHUB_OUTPUT"`).
 *
 * - main only ever takes a commit that was checked on its own branch: a run for it finds that and checks nothing twice.
 * - Rules, types, lint and unit tests run for every change: some tests read documents, others the Agent's sources.
 * - The build, the database and the browsers run for code, the Go Agent and the container image when they changed.
 * - Everything (the other browsers, Windows) runs every night and for a version that has not been released yet.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DOCUMENT = /^(docs\/|LICENSE$)|\.md$/;
export const gateBranch = (sha) => `gate/${sha.slice(0, 12)}`;
export const runsOnGate = (runs, sha) => runs.filter(run => run.head_branch === gateBranch(sha) && run.head_sha === sha && run.event === "push");
const WORKFLOW = /^\.github\/workflows\//;
// Only full runs install the Windows archive and start the two external WebDAV providers.
const FULL_INPUTS = [
  /^(?:\.github\/workflows\/ci\.yml|scripts\/(?:ci-scope|ci-gate|run-browser-groups|windows-smoke|lib\/installed-app-check)\.mjs|e2e\/groups\.json)$/,
  /^deploy\/windows\/.*\.(?:ps1|mjs)$/,
  /^src\/lib\/storage\/(?:webdav-(?:client|config|credentials)|drivers\/webdav|__tests__\/webdav-provider\.integration\.test)\.ts$/,
];
const AGENT = /^agent-files\//;
const PACKAGES = /^package(-lock)?\.json$/;
const IMAGE_INPUTS = [
  PACKAGES,
  /^(Dockerfile|\.dockerignore|docker|prisma(\/|\.config\.ts$)|next\.config\.ts$)/,
  /^deploy\/(check-upgrade-migrations|runtime-assets)\.mjs$/,
  /^scripts\/(docker-smoke|release-migrate|check-app-ready|check-ssh-gateway|backup|restore|restore-drill|run-tool|lib\/[\w-]+)\.mjs$/,
  /^scripts\/(patch-minimatch-legacy|run-with-build-memory|guard-live-next-build)\.mjs$/,
  /^scripts\/(seal-stored-secrets|upload-recovery(-backup)?|reset-password|reset-2fa|admin-consistency-check)\.ts$/,
  /^src\/(server|worker|ssh-ws-proxy)\.ts$/,
];

const pages = (browser) => ({ name: `pages, ${browser}`, browser, groups: "public authenticated" });
const site = (browser) => ({ name: `site, ${browser}`, browser, groups: "ui" });
const chromium = (name, groups) => ({ name, browser: "chromium", groups });

/**
 * The browser jobs: every page and journey on Chromium, and in a full run the pages on the other two engines. The groups
 * (e2e/groups.json) are cut so that no job has more than about four minutes of tests: move a spec when one has.
 */
export function browserJobs({ full, nightly }) {
  return [
    ...(nightly ? [chromium("every page and view", "matrix")] : []),
    ...(full ? [site("webkit"), site("firefox")] : []),
    chromium("journeys 3", "journeys-3"), chromium("journeys 2", "journeys-2"), chromium("journeys 1", "journeys-1"),
    site("chromium"), chromium("layout", "layout"),
    ...(full ? [pages("webkit"), pages("firefox")] : []),
    pages("chromium"),
  ];
}

/**
 * `files` is null when the list is not known or too long to know in full: then everything is checked.
 * @param {{ byHand: boolean, nightly: boolean, verified: boolean, released: boolean, files: string[] | null }} run
 */
export function scopeOf({ byHand, nightly, verified, released, files }) {
  const full = nightly || byHand || !released || files === null || files.some(file => FULL_INPUTS.some(pattern => pattern.test(file)));
  const touches = (pattern) => full || files.some((file) => pattern.test(file) || WORKFLOW.test(file));
  const code = full || files.some((file) => !DOCUMENT.test(file) && !AGENT.test(file));
  const run = !verified;
  return {
    run,
    code: run && code,
    agent: run && touches(AGENT),
    image: run && IMAGE_INPUTS.some(touches),
    packages: run && touches(PACKAGES),
    full: run && full,
    nightly: run && nightly,
    browsers: run && code ? browserJobs({ full, nightly }) : [],
  };
}

async function main() {
  const nightly = process.env.NIGHTLY === "true";
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId, GH_TOKEN: token } = process.env;
  const ask = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${path}`);
    return response.json();
  };
  /** An unanswered question never skips a check. */
  const orElse = (fallback, question) => question().catch((error) => { console.error(String(error)); return fallback; });

  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const verified = event === "push" && ref === "refs/heads/main" && await orElse(false, async () => {
    const { workflow_runs: runs } = await ask(`actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&status=success`);
    return runsOnGate(runs, sha).some((run) => String(run.id) !== runId);
  });
  const released = await orElse(false, async () => (await ask(`git/ref/tags/v${version}`)) !== null);
  // A comparison lists at most 300 files.
  const files = nightly ? null : await orElse(null, async () => {
    const changed = (await ask(`compare/main...${sha}`))?.files;
    return changed && changed.length > 0 && changed.length < 300 ? changed.flatMap((file) => [file.filename, file.previous_filename ?? []].flat()) : null;
  });
  for (const [name, value] of Object.entries(scopeOf({ byHand: event === "workflow_dispatch", nightly, verified, released, files }))) {
    console.log(`${name}=${typeof value === "boolean" ? value : JSON.stringify(value)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
