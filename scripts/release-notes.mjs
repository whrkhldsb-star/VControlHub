/**
 * The notes of a GitHub release: what CHANGELOG.md says about that version.
 *
 *   node scripts/release-notes.mjs 0.2.12 > notes.md
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CHECKSUMS = "`vch-agent.sha256` and `agent-files.sha256` hold the checksums of the native Agents (`vch-agent-*`) and file Agents (`vch-files-*`).";

export function releaseNotes(changelog, version) {
  const sections = changelog.replaceAll("\r\n", "\n").split(/^## /m);
  const section = sections.find((text) => text.startsWith(`[${version}] `));
  const entries = section?.slice(section.indexOf("\n")).trim();
  if (!entries) throw new Error(`CHANGELOG.md says nothing about ${version}`);
  return `${entries}\n\n${CHECKSUMS}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(releaseNotes(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), process.argv[2] ?? ""));
}
