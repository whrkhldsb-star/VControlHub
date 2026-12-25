#!/usr/bin/env node
/**
 * The checks that need neither a database nor a build: indentation, layers and sizes, permissions, texts in both
 * languages, documents and every generated file. They run side by side, all of them, and each that fails says what to do.
 *
 *   npm run check:static   is everything as it should be?
 *   npm run gen            the same, but writes the indentation, every generated file and every number that has improved
 */
import { spawn } from "node:child_process";

const writing = process.argv.includes("--write");

/** Title, the check, and the command that writes what it compares, where a machine can. */
const checks = [
  ["indentation", "npx tsx scripts/indentation.ts", "npx tsx scripts/indentation.ts --write"],
  ["route catalog", "npm run -s route:catalog -- --check", "npm run -s route:catalog"],
  ["route permissions", "npm run -s route:verify"],
  ["labels of form fields", "npm run -s a11y:audit"],
  ["documents and guide", "npm run -s docs:check", "npm run -s readme:metrics:write && npm run -s guide:build"],
  // Refuses to write a number that has become worse.
  ["layers, sizes and duplicates", "npm run -s arch:check", "npm run -s arch:check:baseline"],
  ["texts of the API", "npm run -s api-copy:audit"],
  ["texts in both languages", "npm run -s i18n:key-check"],
  ["browser catalogs", "npm run -s i18n:compile -- --check", "npm run -s i18n:compile"],
  ["Prisma schema format", "npx prisma format --check", "npx prisma format"],
];
// prisma.config.ts reads it, and nothing here connects.
const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://none:none@127.0.0.1:1/none_test" };

function run([title, check, write]) {
  const command = writing && write ? write : check;
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => {
      console.log(`${code === 0 ? "ok    " : "FAILED"} ${title}`);
      for (const line of output.split("\n")) if (line.startsWith("warning: ")) console.log(`  ${line}`);
      if (code !== 0) console.log(`${output.trim()}\n  again: ${command}${write && !writing ? "\n  if it is only out of date: npm run gen" : ""}\n`);
      resolve(code === 0);
    });
  });
}

const queue = [...checks];
// The others read the sources, and the check of the permissions reads the route catalog.
const passed = writing ? [await run(queue.shift()), await run(queue.shift())] : [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let check; (check = queue.shift());) passed.push(await run(check));
}));
process.exit(passed.every(Boolean) ? 0 : 1);
