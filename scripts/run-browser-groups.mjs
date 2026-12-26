#!/usr/bin/env node
/**
 * Runs named groups of browser specs (e2e/groups.json) one after the other against the server PLAYWRIGHT_BASE_URL names:
 *   node scripts/run-browser-groups.mjs "public authenticated" [playwright arguments…]
 * `matrix` is the site group with every page in every size and theme. Every group runs even when one before it failed, so
 * that one run tells everything that is wrong.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const groups = JSON.parse(readFileSync(new URL("../e2e/groups.json", import.meta.url), "utf8"));
const [wanted = "", ...playwrightArgs] = process.argv.slice(2);
const names = wanted.split(/\s+/).filter(Boolean);
const unknown = names.filter((name) => name !== "matrix" && !groups[name]);
if (!names.length || unknown.length) {
  console.error(`Usage: node scripts/run-browser-groups.mjs "<group> …" [playwright arguments…]\nGroups: ${[...Object.keys(groups), "matrix"].join(", ")}`);
  process.exit(2);
}

const playwright = createRequire(import.meta.url).resolve("@playwright/test/cli");
const failed = names.filter((name) => {
  const specs = (name === "matrix" ? ["ui-site"] : groups[name]).map((spec) => `e2e/${spec}.spec.ts`);
  // Layout widths use separate browser contexts on the same read-only fixture. Journeys change account settings.
  const workers = ["ui", "matrix", "layout"].includes(name) ? 2 : 1;
  console.log(`\n== ${name}: ${specs.length} files`);
  const { status } = spawnSync(process.execPath, [playwright, "test", ...specs, `--workers=${workers}`, ...playwrightArgs], {
    stdio: "inherit",
    env: { ...process.env, PLAYWRIGHT_OUTPUT_DIR: `${process.env.PLAYWRIGHT_OUTPUT_DIR ?? ".playwright-output"}/${name}`, UI_FULL_MATRIX: name === "matrix" ? "1" : "0" },
  });
  return status !== 0;
});
if (failed.length) {
  console.error(`\nFailed: ${failed.join(", ")}`);
  process.exit(1);
}
