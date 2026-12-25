import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { releaseNotes } from "../release-notes.mjs";

const changelog = ["# Changelog", "", "## [Unreleased]", "", "- **Not yet.** Waits.", "", "## [1.2.0] - 2026-12-25", "", "- **New.** One.", "- **Also.** Two.", "", "## [1.1.0] - 2026-12-01", "", "- **Old.** Three.", ""].join("\r\n");

it("are what the changelog says about that version, and where the checksums are", () => {
  const notes = releaseNotes(changelog, "1.2.0");
  expect(notes).toMatch(/^- \*\*New\.\*\* One\.\n- \*\*Also\.\*\* Two\.\n\n`vch-agent\.sha256`/);
  expect(notes).not.toMatch(/Waits|Three/);
  expect(releaseNotes(changelog, "1.1.0")).toContain("Three.");
});

it("stop a release the changelog says nothing about", () => {
  for (const version of ["1.3.0", "1.2", "Unreleased", ""]) expect(() => releaseNotes(changelog, version)).toThrow(/says nothing/);
});

it("exist for every version of this changelog", async () => {
  const text = await readFile("CHANGELOG.md", "utf8");
  const versions = [...text.matchAll(/^## \[(\d+\.\d+\.\d+)\] /gm)].map((match) => match[1]!);
  expect(versions.length).toBeGreaterThan(5);
  for (const version of versions) expect(releaseNotes(text, version).length, version).toBeGreaterThan(200);
});
