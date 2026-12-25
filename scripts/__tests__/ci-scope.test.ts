import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { notPassed } from "../ci-gate.mjs";
import { scopeOf } from "../ci-scope.mjs";

const change = (files: string[] | null, run: Partial<Parameters<typeof scopeOf>[0]> = {}) => scopeOf({ byHand: false, nightly: false, verified: false, released: true, files, ...run });
const browsers = (scope: ReturnType<typeof scopeOf>) => scope.browsers.map((job) => job.name);

describe("what a CI run checks", () => {
  it("runs the code's checks for code, on Chromium alone", () => {
    const scope = change(["src/lib/files/service.ts", "docs/ci-gates.md"]);
    expect(scope).toMatchObject({ run: true, code: true, agent: false, image: false, packages: false, full: false });
    expect(browsers(scope)).toEqual(["pages, chromium", "site, chromium", "layout 1/2", "layout 2/2", "journeys 1", "journeys 2", "journeys 3"]);
  });

  it("leaves the build, the database and the browsers out for documents", () => {
    expect(change(["README.md", "docs/guide.html", "CHANGELOG.md"])).toMatchObject({ run: true, code: false, agent: false, image: false, full: false, browsers: [] });
  });

  it("takes a text file that a script reads for code", () => {
    expect(change(["deploy/lib/release-directories.txt"])).toMatchObject({ code: true });
  });

  it("adds the Agent, the image and the packages when they changed", () => {
    expect(change(["agent-files/internal/files/root.go"])).toMatchObject({ code: false, agent: true, image: false });
    expect(change(["prisma/schema.prisma"])).toMatchObject({ code: true, agent: false, image: true, packages: false });
    expect(change(["package-lock.json"])).toMatchObject({ code: true, image: true, packages: true });
  });

  it("builds the image when a file changed that is copied into it", () => {
    const copied = [...readFileSync(join(__dirname, "../../Dockerfile"), "utf8").matchAll(/^COPY --from=builder (.+) \S+$/gm)].flatMap(([, files]) => files!.split(" "))
      .map((file) => file.replace("/app/", "")).filter((file) => !/^(\.next|dist|node_modules|public|src\/generated)(\/|$)/.test(file))
      .flatMap((file) => file.includes("*") ? globSync(file, { cwd: join(__dirname, "../..") }).map((one) => one.replaceAll("\\", "/")) : [file]);
    expect(copied.length).toBeGreaterThan(10);
    expect(copied.filter((file) => !change([file === "prisma/migrations" ? "prisma/migrations/x/migration.sql" : file]).image)).toEqual([]);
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
  const workflow = (name: string) => load(readFileSync(join(__dirname, "../../.github/workflows", name), "utf8")) as { jobs: Record<string, { name?: string; if?: string; needs?: string[]; steps: Array<{ name?: string; run?: string; shell?: string }> }> };
  const { jobs } = workflow("ci.yml");

  it("is red when nothing said what the commit needs, although every job was left out", () => {
    const results = (scope: object, others: Record<string, string> = {}) => ({
      scope: { result: "success", ...scope },
      ...Object.fromEntries(Object.keys(jobs).filter((job) => job !== "scope" && job !== "ci").map((job) => [job, { result: others[job] ?? "skipped" }])),
    });
    expect(notPassed(results({ outputs: {} }))).toEqual(["scope, which did not say what this commit needs"]);
    expect(notPassed(results({ outputs: { run: "true" } }))).toEqual(["checks", "unit-tests"]);
    expect(notPassed(results({ outputs: { run: "true" } }, { checks: "success", "unit-tests": "success", browser: "failure", docker: "cancelled" }))).toEqual(["docker", "browser"]);
    expect(notPassed(results({ outputs: { run: "true" } }, { checks: "success", "unit-tests": "success" }))).toEqual([]);
    expect(notPassed(results({ outputs: { run: "false" } }))).toEqual([]);
    expect(notPassed(results({ result: "failure", outputs: {} }))).toContain("scope");
  });

  it("loses no failure in a pipe", () => {
    // GitHub's own shell for a step has no pipefail; `shell: bash` has. A pipe that ends in || says itself what then happens.
    const steps = ["ci.yml", "release.yml"].flatMap((name) => Object.values(workflow(name).jobs).flatMap((job) => job.steps));
    const lost = steps.filter(({ run, shell }) => run && /[^|]\|[^|]/.test(run.replace(/\$\{\{[\s\S]*?\}\}|'[^']*'/g, "")) && shell !== "bash" && !run.includes("pipefail"));
    expect(lost.map((step) => step.name)).toEqual([]);
  });

  it("runs the unit tests for documents and the Agent too, which some of them read", () => {
    for (const job of ["checks", "unit-tests"]) expect(jobs[job]!.if).toBe("needs.scope.outputs.run == 'true'");
  });

  it("waits for every other job, so that none can fail unnoticed", () => {
    const { ci, ...others } = jobs;
    expect(ci).toMatchObject({ name: "CI", if: "always()" });
    expect(ci!.needs!.toSorted()).toEqual(Object.keys(others).toSorted());
  });
});
