/**
 * Every source file indents with two spaces; Go keeps the tabs of gofmt.
 *
 *   npm run check:static   names the files that do not
 *   npm run gen            rewrites them
 *
 * The rule is for the lines inside a template too: a tab that belongs to its content is written `\t`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function withTwoSpaces(text: string): string {
  return text.replace(/^[ \t]*\t[ \t]*/gm, (indent) => indent.replaceAll("\t", "  "));
}

function main() {
  const writing = process.argv.includes("--write");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs", "*.css"], { encoding: "utf8" })
    .split("\0").filter((file) => file && existsSync(file));
  const wrong = files.filter((file) => {
    const text = readFileSync(file, "utf8");
    const right = withTwoSpaces(text);
    if (writing && right !== text) writeFileSync(file, right);
    return right !== text;
  });
  if (wrong.length === 0) return;
  console.log(`${wrong.length} files ${writing ? "now indent" : "do not indent"} with two spaces:\n${wrong.slice(0, 50).map((file) => `  ${file}`).join("\n")}`);
  if (!writing) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
