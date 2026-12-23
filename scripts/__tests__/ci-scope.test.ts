import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { scopeOf } from "../ci-scope.mjs";

const change = (files: string[] | null, run: Partial<Parameters<typeof scopeOf>[0]> = {}) => scopeOf({ byHand: false, nightly: false, verified: false, released: true, files, ...run });
const browsers = (scope: ReturnType<typeof scopeOf>) => scope.browsers.map((job) => job.name);

describe("what a CI run checks", () => {
	it("runs the code's checks for code, on Chromium alone", () => {
		const scope = change(["src/lib/files/service.ts", "docs/ci-gates.md"]);
		expect(scope).toMatchObject({ run: true, code: true, agent: false, image: false, packages: false, full: false });
		expect(browsers(scope)).toEqual(["pages, chromium", "site, chromium", "journeys 1/5", "journeys 2/5", "journeys 3/5", "journeys 4/5", "journeys 5/5"]);
	});

	it("leaves everything but the static checks out for documents", () => {
		expect(change(["README.md", "docs/guide.html", "CHANGELOG.md"])).toMatchObject({ run: true, code: false, agent: false, image: false, full: false, browsers: [] });
	});

	it("adds the Agent, the image and the packages when they changed", () => {
		expect(change(["agent-files/internal/files/root.go"])).toMatchObject({ code: false, agent: true, image: false });
		expect(change(["prisma/schema.prisma"])).toMatchObject({ code: true, agent: false, image: true, packages: false });
		expect(change(["package-lock.json"])).toMatchObject({ code: true, image: true, packages: true });
	});

	it("checks every part of the pipeline when the pipeline itself changed", () => {
		expect(change([".github/workflows/ci.yml"])).toMatchObject({ code: true, agent: true, image: true, packages: true, full: false });
	});

	it("runs everything for a version that is not released yet, at night, by hand, and when the change is not known", () => {
		for (const scope of [change(["README.md"], { released: false }), change(null, { nightly: true }), change(["README.md"], { byHand: true }), change(null)]) {
			expect(scope).toMatchObject({ code: true, agent: true, image: true, packages: true, full: true });
			expect(browsers(scope)).toEqual(expect.arrayContaining(["pages, firefox", "site, webkit"]));
		}
		expect(browsers(change(null, { nightly: true }))).toContain("every page and view");
		expect(change(["README.md"], { released: false }).nightly).toBe(false);
	});

	it("checks nothing twice: main took a commit that has passed", () => {
		expect(change(null, { verified: true })).toEqual({ run: false, code: false, agent: false, image: false, packages: false, full: false, nightly: false, browsers: [] });
	});
});

describe("the CI check that main asks for", () => {
	it("waits for every other job, so that none can fail unnoticed", () => {
		const { jobs } = load(readFileSync(join(__dirname, "../../.github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { name?: string; needs?: string[] }> };
		const { ci, ...others } = jobs;
		expect(ci).toMatchObject({ name: "CI", if: "always()" });
		expect(ci!.needs!.toSorted()).toEqual(Object.keys(others).toSorted());
	});
});
