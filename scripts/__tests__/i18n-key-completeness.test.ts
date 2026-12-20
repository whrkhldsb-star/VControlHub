// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The key check is a gate: a key that no dictionary has is shown to people as the key itself. It used to look
 * at `t("…")` only, so the remote-desktop probe answered "apiCopy.server.not.found.b3aa1f7c" for a server that
 * does not exist — the key went through `apiCopy()`. Run against a fixture, every translator the code base
 * uses must be read.
 */
const repo = path.resolve(".");
const tsxCli = path.join(repo, "node_modules", "tsx", "dist", "cli.mjs");

describe.skipIf(!existsSync(tsxCli))("i18n:key-check gate", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), "vch-i18n-keys-"));
		mkdirSync(path.join(root, "src", "lib", "i18n", "dictionaries"), { recursive: true });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const run = (keys = ["fixture.known"]) => {
		const dictionary = (value: string) => JSON.stringify(Object.fromEntries(keys.map((key) => [key, value])));
		writeFileSync(
			path.join(root, "src", "lib", "i18n", "dictionaries", "fixture.ts"),
			`export const zh = ${dictionary("已知")};\nexport const en = ${dictionary("Known")};\n`,
		);
		return spawnSync(process.execPath, [tsxCli, path.join(repo, "scripts", "i18n-key-completeness.ts")], {
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, I18N_KEY_CHECK_ROOT: root },
		});
	};
	const source = (body: string) => writeFileSync(path.join(root, "src", "code.ts"), body);
	const expressions = (calls: Record<string, string>) =>
		source(Object.entries(calls).map(([name, call]) => `export const ${name}Text = ${call};`).join("\n"));

	it("fails when only the dictionary, a comment or an unrelated prefix names a key", () => {
		source('// t("fixture.known")\nexport const prefix = "fixture";');
		const result = run();
		expect(result.status).toBe(1);
		expect(result.stdout).toContain("orphanInDict=1");
		expect(result.stderr).toContain("fixture.known");
	});

	it("recognizes distinct dynamic key prefixes in all five expressions", () => {
		const calls = {
			enumLabel: 'enumLabel(t, "enumLabel", value)',
			eventLabel: 'eventLabel(t, "eventLabel", value)',
			label: 'label(locale, "label", value)',
			nested: '`${t(`nested.${name}`)} ${count}`',
			concat: 't("concat." + name)',
		};
		expressions(calls);
		const result = run(Object.keys(calls).map((prefix) => `${prefix}.known`));
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("used=5  definedZh=5  definedEn=5");
		expect(result.stdout).toContain("missingInDict=0  orphanInDict=0  zhEnMismatch=0");
	});

	it("passes when every key that is asked for exists", () => {
		source(`export const a = t("fixture.known");\nexport const b = apiCopy("fixture.known");\n`);
		const result = run();
		expect(result.status, result.stderr).toBe(0);
	});

	it("reports a distinct missing key for each translator", () => {
		const calls = {
			t: 't("missing.t")',
			apiCopy: 'apiCopy("missing.apiCopy")',
			tr: 'tr("missing.tr", { name })',
			tt: 'tt("missing.tt")',
			browserT: 'browserT("missing.browserT", locale)',
			serviceT: 'serviceT("missing.serviceT")',
			translate: 'translate("missing.translate", locale)',
			tRef: 'tRef.current("missing.tRef")',
			tplT: 'tplT("missing.tplT")',
		};
		expressions(calls);
		const result = run([]);
		expect(result.status, result.stdout + result.stderr).toBe(1);
		const reported = Array.from(result.stderr.matchAll(/^  - (\S+)$/gm), (match) => match[1]);
		expect(reported.sort()).toEqual(Object.keys(calls).map((name) => `missing.${name}`).sort());
		expect(result.stdout).toContain("missingInDict=9  orphanInDict=0  zhEnMismatch=0");
	});

	it("does not take a string in a comment or another function's argument for a key", () => {
		source(`// t("fixture.missing")\nexport const action = audit("fixture.missing");\nexport const known = t("fixture.known");\n`);
		const result = run();
		expect(result.status, result.stderr).toBe(0);
	});
});

/**
 * CI runs the test job, not `npm run verify`, so the gate never looked at the code base there: a key missing
 * from the dictionaries, or present in one language only, could reach main with every required check green.
 */
describe.skipIf(!existsSync(tsxCli))("the code base's own keys", () => {
	it("all resolve in both languages and have a reference", () => {
		const env = { ...process.env };
		delete env.I18N_KEY_CHECK_ROOT;
		const result = spawnSync(process.execPath, [tsxCli, path.join(repo, "scripts", "i18n-key-completeness.ts")], {
			cwd: repo,
			encoding: "utf8",
			env,
		});
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		expect(result.stdout).toContain("missingInDict=0  orphanInDict=0  zhEnMismatch=0");
	}, 45_000);
});
