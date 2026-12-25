// @vitest-environment node
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

/** The rules of AGENTS.md that eslint.config.mjs holds: each refuses what it is for and lets the usual way pass. */
const eslint = new ESLint({
  cwd: process.cwd(),
  // The files below do not exist, so the rules that read the types of the whole program cannot look at them.
  overrideConfig: [{
    files: ["**/*.ts"],
    languageOptions: { parserOptions: { project: null } },
    rules: Object.fromEntries(["no-floating-promises", "await-thenable", "no-misused-promises"].map((name) => [`@typescript-eslint/${name}`, "off"])),
  }],
});
async function errors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return result?.messages.filter((message) => message.severity === 2).map((message) => message.ruleId);
}
const IMPORT = "no-restricted-imports", PATTERN = "no-restricted-syntax";

describe("only audit history includes archived customers", () => {
  it.each([
    ["src/lib/job/service.ts", 'import { teamWhere as scope } from "@/lib/auth/team-scope"; export { scope };', [IMPORT]],
    ["src/app/x/page.tsx", 'export { rawTeamScope as scope } from "../../lib/auth/team-scope";', [IMPORT]],
    ["src/lib/auth/helper.ts", 'import * as scope from "./team-scope"; export { scope };', [IMPORT]],
    ["src/lib/storage/service.ts", 'export const load = () => import("../auth/team-scope");', [PATTERN]],
    ["src/lib/audit/service.ts", 'export { rawTeamScope, teamWhere } from "../auth/team-scope";', [IMPORT]],
    ["src/lib/composition/audit-chain.ts", 'export { teamWhere, rawTeamScope } from "@/lib/auth/team-scope";', [IMPORT]],
    ["src/lib/job/service.ts", 'export { activeCustomerTeamWhere, rawActiveCustomerScope } from "@/lib/auth/team-scope";', []],
  ])("checks customer filters in %s", async (file, code, expected) => {
    expect(await errors(file, code)).toEqual(expected);
  });
});

describe("layers", () => {
  it.each([
    ["src/app/api/x/route.ts", 'import { prisma } from "@/lib/db"; import type { Prisma } from "@prisma/client"; export { prisma, type Prisma };', [IMPORT, IMPORT]],
    ["src/app/x/page.tsx", 'export const db = () => import("../../lib/db/client");', [PATTERN]],
    ["src/components/x.tsx", 'import "@/app/page"; import "../lib/db"; import type { User } from "../../app/account/types"; export type { User };', [IMPORT, IMPORT, IMPORT]],
    ["src/components/lazy.ts", 'export const load = () => import("../app/account/actions");', [PATTERN]],
    ["src/lib/jobs/service.ts", 'import "@/components/ui"; export { now } from "@/app/time";', [IMPORT, IMPORT]],
    ["src/lib/jobs/service.ts", 'import { a } from "@/lib/server/service-internals"; import "@/lib/ai/internal/chat"; export { a };', [IMPORT, IMPORT]],
    ["src/lib/jobs/index.ts", 'export * from "./queues"; export { run } from "./service";', [PATTERN]],
  ])("refuses what %s may not import", async (file, code, expected) => {
    expect(await errors(file, code)).toEqual(expected);
  });

  it.each([
    ["src/app/x/page.tsx", 'import { list } from "@/lib/server/service"; import "@/lib/dbx"; import "@prisma/client-extra"; export { list };'],
    ["src/components/x.tsx", 'import "@/application/time"; import "../lib/app"; import "./app-shell/view";'],
    ["src/lib/server/service.ts", 'import { a } from "./service-internals"; import "@/lib/settings/internal-keys"; import "@/lib/db"; export { a };'],
    ["src/lib/jobs/__tests__/service.test.ts", 'import "@/app/page"; export * from "@/components/ui";'],
  ])("lets %s import what it may", async (file, code) => {
    expect(await errors(file, code)).toEqual([]);
  });
});

describe("patterns", () => {
  it.each([
    ["a copy of a shared helper", "function isRecord() {} const formatTime = (iso: string) => iso; const usePanel = () => { const readCookie = useCallback((name: string) => name, []); }; class A { getWorkerState() {} } async function hasActiveCopyJob() {}", 5],
    ["an error with a code glued on", 'export const a = Object.assign(new Error("boom"), { code: "E" }); Object.assign(new Error() as Error, details);', 2],
    ["an error known by its name", 'if (err?.name === "AbortError" || "LeaseLostError" !== (err as Error).name) stop();', 2],
    ["an error known by its text", 'if (err.message === "retry" || "stop" === String(err.message) || error?.message.includes("x") || (err as Error).message?.startsWith("x") || /x/i.test(error.message) || String(e.message).includes("y")) stop();', 6],
    ["a question whether the database client has a method", 'if (typeof prisma.job?.findMany === "function" && typeof tx.$queryRaw !== "function") go(prisma.job?.findMany({}), tx.lease?.count);', 5],
    ["a sign-in cookie read by hand", "export const read = (name: string) => cookies.get(`__Host-${name}`) ?? cookies.get(name);", 1],
    ["a server action", '"use server";\nexport async function a() { "use server"; }', 2],
    ["a storage driver compared by name", 'if (node.driver === "SFTP" || "LOCAL" !== storageNode?.driver || nextDriver === StorageDriver.AGENT || ["LOCAL", "SFTP"].includes(driver)) a(); switch (input.driver) { case "WEBDAV": case "AGENT": break; default: break; }', 6],
  ])("refuses %s", async (_what, code, count) => {
    expect(await errors("src/lib/files/copy.ts", code)).toEqual(Array(count).fill(PATTERN));
  });

  it("refuses an answer that is not checked, outside of signing in and out", async () => {
    const code = "export const GET = () => NextResponse.json({}); export const POST = () => Response.json({});";
    expect(await errors("src/app/api/x/route.ts", code)).toEqual([PATTERN, PATTERN]);
    expect(await errors("src/app/api/auth/signout/route.ts", code)).toEqual([]);
  });

  it("knows the usual ways from the refused ones", async () => {
    expect(await errors("src/lib/files/copy.ts", [
      "export const formatSize = formatImageSize; hasActiveJob(); function hasActiveJobs() {}",
      "Object.assign(new TypeError(), details); Object.assign({}, new Error()); other.assign(new Error(), {});",
      'if (typeof err.message === "string" && err.name === "Alice" && err.message === other.message && message.includes("port") && text.includes("message")) more();',
      'if (container.logDriver === "json-file" || node.driver === other.driver || typeof driver === "string") more();',
      'const label = "use server"; export { label };',
      'if (typeof summary.count === "number" && typeof callback === "function" && row?.job?.name && prisma.job.findMany({ where: { id: input?.id } })) more();',
    ].join("\n"))).toEqual([]);
    expect(await errors("src/lib/storage/drivers/sftp.ts", 'export const own = (driver: string) => driver === "SFTP";')).toEqual([]);
    expect(await errors("src/lib/files/__tests__/copy.test.ts", 'function isRecord() {} if (err.message === "x") isRecord();')).toEqual([]);
  });
});

it("finds a name that a plain script uses and nobody defined", async () => {
  const code = 'import path from "node:path"; export const at = () => setTimeout(() => console.log(path.sep, process.pid, forgottenHelper(status)), 5);';
  expect(await errors("scripts/lib/dump-lines.mjs", code)).toEqual(["no-undef", "no-undef"]);
  expect(await errors("src/lib/format/bytes.ts", code)).toEqual([]);
});

it("wants a name for a button that shows only an icon", async () => {
  const button = (attributes: string, inside: string, tag = "button") => errors("src/components/close.tsx", `export const Close = ({ t, X, ActionButton, rest }) => <${tag} ${attributes}>${inside}</${tag}>;`);
  for (const [attributes, inside] of [["", "<X aria-hidden />"], ["onClick={() => close()}", "<svg><path /></svg>"], ["", "<span><X /></span>"]] as const) {
    expect(await button(attributes, inside), inside).toEqual([PATTERN]);
    expect(await button(attributes, inside, "ActionButton"), inside).toEqual([PATTERN]);
  }
  for (const [attributes, inside] of [['aria-label="Close"', "<X />"], ['title={t("close")}', "<X />"], ["", '{t("close")}'], ["", "<X /><span>Close</span>"], ["", '<X /><span>{t("close")}</span>'], ["{...rest}", "<X />"]] as const) {
    expect(await button(attributes, inside), attributes + inside).toEqual([]);
  }
});

it("keeps statically traceable OS paths out of production modules", async () => {
  const rule = "project/no-static-os-paths";
  const named = 'import { tmpdir as scratch } from "node:os"; export const dir = scratch();';
  expect(await errors("src/lib/runtime/work-dirs.ts", named)).toEqual([rule]);
  expect(await errors("src/app/api/files/route.ts", 'import { homedir } from "os"; export const dir = homedir();')).toEqual([rule]);
  expect(await errors("src/components/card.tsx", 'import * as sys from "node:os"; export const info = sys.userInfo();')).toEqual([rule]);
  expect(await errors("src/lib/type-guards.ts", 'import host from "os"; export const dir = host.tmpdir();')).toEqual([rule]);
  expect(await errors("src/entry.cjs", 'const { tmpdir } = require("os"); tmpdir();')).toContain(rule);
  expect(await errors("src/lib/docker/identity.ts", 'import os from "node:os"; export const name = os.hostname();')).toEqual([]);
  for (const file of [
    "src/lib/runtime/platform-paths.ts", "src/server.ts", "src/worker.ts", "src/ssh-ws-proxy.ts",
    "src/ssh-ws-proxy/gateway.ts", "src/test/setup.ts", "src/lib/runtime/__tests__/scratch.test.ts",
  ]) {
    expect(await errors(file, named), file).toEqual([]);
  }
});
