import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * `globals.css` defines `--tone-bg` for the tone names of `Tone` (`src/lib/ui/classes.ts`) only, and the rule
 * that consumes it is `[data-tone] { background-color: var(--tone-bg) }`. Any other value resolves to an
 * undefined variable and paints nothing: the users page once shipped four differently labelled buttons that all
 * rendered as the same colourless outline, and the operation-task list six statuses that looked alike.
 */
const VALID_TONES = new Set(["accent", "info", "success", "warning", "danger", "neutral"]);

const SRC_ROOT = join(process.cwd(), "src");

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) collectTsxFiles(path, out);
    else if (entry.endsWith(".tsx")) out.push(path);
  }
  return out;
}

/** Drop comments so prose that quotes the broken pattern is not flagged. */
function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/\/\/[^\n]*/g, "");
}

describe("data-tone vocabulary", () => {
  it("only uses the tone names globals.css defines", () => {
    const offenders: string[] = [];
    for (const file of collectTsxFiles(SRC_ROOT)) {
      const source = stripComments(readFileSync(file, "utf8"));
      for (const match of source.matchAll(/data-tone="([^"]*)"/g)) {
        const tone = match[1]!;
        if (!VALID_TONES.has(tone)) {
          offenders.push(`${file.slice(SRC_ROOT.length + 1)}: data-tone="${tone}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
