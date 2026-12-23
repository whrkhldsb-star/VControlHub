#!/usr/bin/env node
/**
 * The checks that need neither a database nor a build: layers and sizes, permissions, texts in both languages, documents
 * and every generated file. They run side by side, all of them, and each that fails says what to do.
 */
import { spawn } from "node:child_process";

const checks = [
	["route catalog", "route:catalog -- --check"],
	["route permissions", "route:verify"],
	["permission drift", "rbac:audit -- --no-write"],
	["accessibility snapshot", "a11y:audit -- --check"],
	["documents and guide", "docs:check"],
	["layers, sizes and duplicates", "arch:check"],
	["texts of the API", "api-copy:audit"],
	["texts in both languages", "i18n:key-check"],
	["browser catalogs", "i18n:compile -- --check"],
	["Prisma schema format", null, "npx prisma format --check"],
];
// prisma.config.ts reads it, and nothing here connects.
const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://none:none@127.0.0.1:1/none_test" };

function run([title, script, command = `npm run -s ${script}`]) {
	return new Promise((resolve) => {
		const child = spawn(command, { shell: true, env });
		let output = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
		child.on("close", (code) => {
			console.log(`${code === 0 ? "ok    " : "FAILED"} ${title}`);
			if (code !== 0) console.log(`${output.replace(/^.*not found\. Continuing without it\.\r?\n/gm, "").trim()}\n  again: ${command}\n`);
			resolve(code === 0);
		});
	});
}

const queue = [...checks], passed = [];
await Promise.all(Array.from({ length: 4 }, async () => {
	for (let check; (check = queue.shift());) passed.push(await run(check));
}));
process.exit(passed.every(Boolean) ? 0 : 1);
