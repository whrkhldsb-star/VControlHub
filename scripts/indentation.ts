/**
 * Every source file indents with two spaces; Go keeps the tabs of gofmt.
 *
 *   npm run check:static   names the files that do not
 *   npm run gen            rewrites tabs
 *
 * The rule is for the lines inside a template too: a tab that belongs to its content is written `\t`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export function withTwoSpaces(text: string): string {
  return text.replace(/^[ \t]*\t[ \t]*/gm, (indent) => indent.replaceAll("\t", "  "));
}

/** Code that begins one space in: one space a level. A program inside a template (Python, shell) is its content. */
export function indentsWithOneSpace(file: string, text: string): boolean {
  if (!/^ [^ *]/m.test(text) || file.endsWith(".css")) return false;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): boolean => {
    const start = node.getStart(source);
    return (text[start - 1] === " " && (start === 1 || text[start - 2] === "\n")) || (ts.forEachChild(node, visit) ?? false);
  };
  return visit(source);
}

function main() {
  const writing = process.argv.includes("--write");
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.ts", "*.tsx", "*.js", "*.mjs", "*.cjs", "*.css"], { encoding: "utf8" })
    .split("\0").filter((file) => file && existsSync(file));
  const oneSpace: string[] = [];
  const wrong = files.filter((file) => {
    const text = readFileSync(file, "utf8");
    if (indentsWithOneSpace(file, text)) oneSpace.push(file);
    const right = withTwoSpaces(text);
    if (writing && right !== text) writeFileSync(file, right);
    return right !== text;
  });
  const listed = (names: string[]) => names.slice(0, 50).map((file) => `  ${file}`).join("\n");
  if (wrong.length > 0) console.log(`${wrong.length} files ${writing ? "now indent" : "do not indent"} with two spaces:\n${listed(wrong)}`);
  if (oneSpace.length > 0) console.log(`${oneSpace.length} files indent with one space a level, two are the rule:\n${listed(oneSpace)}`);
  if (oneSpace.length > 0 || (wrong.length > 0 && !writing)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
