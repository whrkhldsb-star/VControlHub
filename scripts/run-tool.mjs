#!/usr/bin/env node
/**
 * Runs a tool of the administrator with the installation's environment files: the built one where VControlHub is
 * installed, the source in a checkout. (Through node itself, because Windows cannot start npx.cmd without a shell.)
 *
 *   node scripts/run-tool.mjs reset-2fa <username>
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const [name, ...args] = process.argv.slice(2);
const environment = [".env", ".env.local", ".env.runtime"].filter((file) => existsSync(file)).map((file) => `--env-file=${file}`);
const built = `dist/${name}.js`;
const program = existsSync(built) ? [...environment, built] : [...environment, createRequire(import.meta.url).resolve("tsx/cli"), `scripts/${name}.ts`];
process.exit(spawnSync(process.execPath, [...program, ...args], { stdio: "inherit" }).status ?? 1);
