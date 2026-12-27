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
    expect(browsers(scope).sort()).toEqual(["journeys 1", "journeys 2", "journeys 3", "layout", "pages, chromium", "site, chromium"]);
    expect(scope.browsers.find(job => job.name === "layout")).toEqual({ name: "layout", browser: "chromium", groups: "layout" });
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
    const copied = [...readFileSync(join(__dirname, "../../Dockerfile"), "utf8").matchAll(/^COPY (.+) \S+$/gm)]
      .flatMap(([, files]) => files!.split(/\s+/)).filter(file => !file.startsWith("--") && file !== ".")
      .map((file) => file.replace("/app/", "")).filter((file) => !/^(\.next|dist|node_modules|public|src\/generated)(\/|$)/.test(file))
      .flatMap((file) => file.includes("*") ? globSync(file, { cwd: join(__dirname, "../..") }).map((one) => one.replaceAll("\\", "/")) : [file]);
    expect(copied.length).toBeGreaterThan(10);
    expect(copied).toContain("scripts/patch-minimatch-legacy.mjs");
    expect(copied.filter((file) => !change([file === "prisma/migrations" ? "prisma/migrations/x/migration.sql" : file]).image)).toEqual([]);
  });

  it("checks every part of the pipeline when the pipeline itself changed", () => {
    for (const file of [".github/workflows/ci.yml", "scripts/ci-scope.mjs", "scripts/ci-gate.mjs", "scripts/run-browser-groups.mjs", "scripts/windows-smoke.mjs", "scripts/lib/installed-app-check.mjs", "e2e/groups.json"]) {
      expect(change([file])).toMatchObject({ code: true, agent: true, image: true, packages: true, full: true });
    }
  });

  it("exercises the Windows installer and live WebDAV providers when their inputs change", () => {
    for (const file of [
      "deploy/windows/install.ps1", "deploy/windows/publish-release.ps1", "deploy/windows/run.ps1", "deploy/windows/read-install-env.mjs",
      "src/lib/storage/webdav-client.ts", "src/lib/storage/webdav-config.ts", "src/lib/storage/webdav-credentials.ts",
      "src/lib/storage/drivers/webdav.ts", "src/lib/storage/__tests__/webdav-provider.integration.test.ts",
    ]) {
      expect(change([file]), file).toMatchObject({ full: true, code: true, nightly: false });
    }
    expect(change(["docs/webdav-compatibility.md", "src/lib/storage/__tests__/webdav-client.test.ts"]).full).toBe(false);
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

  function results(scope: ReturnType<typeof change>, passed: string[]) {
    const outputs = Object.fromEntries(Object.entries(scope).map(([key, value]) => [key, JSON.stringify(value)]));
    return {
      scope: { result: "success", outputs },
      ...Object.fromEntries(Object.keys(jobs).filter(job => job !== "scope" && job !== "ci")
        .map(job => [job, { result: passed.includes(job) ? "success" : "skipped" }])),
    };
  }

  it("rejects incomplete scope outputs, a truncated browser matrix and unexpected failures", () => {
    const docs = results(change(["README.md"]), ["checks", "unit-tests"]);
    expect(notPassed(docs)).toEqual([]);
    expect(notPassed({ ...docs, scope: { result: "success", outputs: {} } })).toHaveLength(1);
    expect(notPassed({ ...docs, scope: { result: "failure" } })).toContain("scope");
    expect(notPassed({ ...docs, browser: { result: "failure" }, docker: { result: "cancelled" } })).toEqual(["docker", "browser"]);
    delete docs.scope.outputs.code;
    expect(notPassed(docs)).toHaveLength(1);
    const full = results(change(null), Object.keys(jobs));
    full.scope.outputs.browsers = "[]";
    expect(notPassed(full)).toHaveLength(1);
  });

  it("allows skipping only jobs outside the scope, including when an expected result disappears", () => {
    const basic = ["checks", "unit-tests"];
    const app = [...basic, "build", "browser", "pg-integration"];
    const full = [...app, "go-agent", "docker", "windows", "unit-tests-windows", "dast-baseline"];
    const verify = (scope: ReturnType<typeof change>, passed: string[]) => {
      const needs = results(scope, passed);
      expect(notPassed(needs)).toEqual([]);
      for (const job of passed) {
        expect(notPassed({ ...needs, [job]: { result: "skipped" } })).toEqual([job]);
        expect(notPassed(Object.fromEntries(Object.entries(needs).filter(([key]) => key !== job)))).toEqual([job]);
      }
    };
    verify(change(null, { verified: true }), []);
    verify(change(["README.md"]), basic);
    verify(change(["agent-files/main.go"]), [...basic, "go-agent", "pg-integration"]);
    verify(change(["src/lib/files/service.ts"]), app);
    verify(change(["src/server.ts"]), [...app, "docker"]);
    verify(change(["prisma/schema.prisma"]), [...app, "docker"]);
    verify(change(null), full);
    verify(change(null, { nightly: true }), [...full, "coverage", "turbopack-smoke", "known-vulnerabilities"]);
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
