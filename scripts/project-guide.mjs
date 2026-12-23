import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "docs/project-overview-and-user-guide.zh-CN.md");
const output = source.replace(/\.md$/, ".html");
const markdown = readFileSync(source, "utf8");
let text = markdown.replaceAll("\r\n", "\n");
const writing = process.argv.includes("--write");
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}
const files = walk(resolve(root, "src/app")).map((path) => relative(root, path).replaceAll("\\", "/"));
const pages = files.filter((path) => path.endsWith("/page.tsx")).length;
const routeFiles = files.filter((path) => /^src\/app\/api\/.*\/route\.ts$/.test(path));
const schema = readFileSync(resolve(root, "prisma/schema.prisma"), "utf8");
const models = [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]);
const routeGroups = new Set(routeFiles.map((path) => path.split("/")[3]));
const inGroup = (group) => routeFiles.filter((path) => path.startsWith(`src/app/api/${group}/`)).length;
/** The numbers the guide states about the code: a build corrects them, the check refuses a stale one. */
const counted = [
  [/\d+(?= 个 `page\.tsx`)/g, () => pages],
  [/\d+(?= 个 API 路由文件)/g, () => routeFiles.length],
  [/\d+(?= 个 Prisma 数据模型)/g, () => models.length],
  [/(?<=第一层路径分为 )\d+(?= 组)/g, () => routeGroups.size],
  [/\d+(?= 个 `route\.ts` 文件)/g, () => routeFiles.length],
  [/(?<=^\| \[`\/api\/[^`]+`\]\(\.\.\/src\/app\/api\/([^)/]+)\/\) \| )\d+(?= \|)/gm, (group) => inGroup(group)],
  [/(?<=^\| \*\*合计\*\* \| \*\*)\d+/gm, () => routeFiles.length],
];
for (const [place, count] of counted) {
  let places = 0;
  text = text.replace(place, (stated, group) => {
    places += 1;
    const actual = String(count(group));
    if (stated !== actual && !writing) throw new Error(`Guide counts stale: ${stated} where the code has ${actual}. Run npm run guide:build`);
    return actual;
  });
  if (!places) throw new Error(`Guide count not found: ${place}`);
}
for (const group of routeGroups) {
  if (!text.includes(`](../src/app/api/${group}/) | `)) throw new Error(`Guide route group missing: /api/${group}`);
}
const md = new MarkdownIt({ html: true }); // trusted repository document only
const assets = JSON.parse(readFileSync(resolve(root, "scripts/project-guide/diagrams.json"), "utf8"));
const defaultFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  if (tokens[index].info.trim() !== "mermaid") return defaultFence(tokens, index, options, env, renderer);
  const diagram = assets[tokens[index].content.trim()];
  if (!diagram) throw new Error("Guide diagram changed: update the reviewed SVG and source in scripts/project-guide/diagrams.json");
  return diagram + "\n";
};
md.renderer.rules.table_open = () => '<div class="table-scroll" tabindex="0"><table>\n';
md.renderer.rules.table_close = () => '</table></div>\n';
const heading = md.renderer.rules.heading_open;
md.renderer.rules.heading_open = (tokens, index, options, env, renderer) => {
  const title = tokens[index + 1]?.content ?? "";
  const number = title.match(/^(\d+\.\d+)\s/);
  if (number) tokens[index].attrSet("id", `section-${number[1].replaceAll(".", "-")}`);
  return heading ? heading(tokens, index, options, env, renderer) : renderer.renderToken(tokens, index, options);
};
const tokens = md.parse(text, {});
const links = [];
function collect(items) {
  for (const token of items) {
    if (token.type === "link_open") links.push(decodeURIComponent(token.attrGet("href")));
    if (token.children) collect(token.children);
  }
}
collect(tokens);
for (const link of links) {
  if (/^(?:https?:|mailto:|#)/.test(link)) continue;
  const pathname = decodeURIComponent(link.split("#")[0]);
  if (!existsSync(resolve(dirname(source), pathname))) throw new Error(`Broken guide link: ${link}`);
}
for (const path of files.filter((path) => /\/(page\.tsx|route\.ts)$/.test(path))) {
  if (!links.includes(`../${path}`)) throw new Error(`Guide entry missing: ../${path}`);
}
for (const name of models) if (!text.includes(`\`${name}\``)) throw new Error(`Guide model missing: ${name}`);
// The reader already has a mobile and desktop TOC.
const body = text.replace(/## 目录\n[\s\S]*?(?=<a id="project")/, "");
const rendered = md.render(body).replace(/(?:<p>)?<a id="([^"]+)"><\/a>(?:<\/p>)?\s*<h2>/g, '<h2 id="$1">');
// The page count in the description is the counted one (it said 55 while the guide said 58). Replacer
// functions: a replacement string would read `$&` or "$`" in the guide's code samples as patterns.
const html = readFileSync(resolve(root, "scripts/project-guide/template.html"), "utf8")
  .replace("{{PAGES}}", () => String(pages))
  .replace("{{CONTENT}}", () => rendered)
  .replaceAll("\r\n", "\n");
const markup = html.replace(/<script>[\s\S]*?<\/script>/g, "");
const ids = [...markup.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
if (ids.length !== new Set(ids).size) throw new Error("Duplicate guide HTML anchors");
for (const [, anchor] of markup.matchAll(/href="#([^"]+)"/g)) {
  if (!ids.includes(anchor)) throw new Error(`Missing guide anchor: ${anchor}`);
}
if (writing) {
  if (markdown !== text) writeFileSync(source, text);
  writeFileSync(output, html);
  console.log("Project guide HTML generated");
} else if (readFileSync(output, "utf8") !== html) {
  throw new Error("Project guide HTML is stale. Run npm run guide:build");
} else {
  console.log(`Project guide verified: ${pages} pages, ${routeFiles.length} routes, ${models.length} models; links, anchors and HTML match`);
}
