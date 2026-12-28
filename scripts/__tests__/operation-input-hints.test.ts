// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { operationInputHints } from "../lib/operation-input-hints";

it("derives method-specific JSON input hints without executing route modules", ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "vch-input-hints-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "src/app/api/example");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022" } }));
  writeFileSync(join(dir, "contracts.ts"), `
    type Change = { id: string } & ({ op: "remove" } | { op: "label"; labels: string[] });
    export declare const body: { _input: { dryRun?: boolean; changes: Change[]; internal?: never } };
    export declare const page: { _input: { limit?: unknown }; _output: { limit: number } };
    export declare const named: { _input: { name: string } };
    export declare function parseSearchParams(request: Request, schema: object): void;
    export declare function withApiRoute(request: Request, options: object): void;
  `);
  writeFileSync(join(dir, "route.ts"), `
    import { body, page, named, parseSearchParams as parse, withApiRoute } from "./contracts";
    throw new Error("route code must never run");
    export const POST = (request: Request) => withApiRoute(request, { "bodySchema": body, querySchema: page });
    export function GET(request: Request) { return delegated(request); }
    function delegated(request: Request) {
      if (new URL(request.url).searchParams.has("name")) return parse(request, named);
      return parse(request, page);
    }
    export function PUT(request: Request) { return new URL(request.url).searchParams.getAll("tag-id"); }
    export function DELETE(request: Request) { return request.headers.get("if-match"); }
  `);

  const path = "/api/example";
  const methods = ["PUT", "DELETE", "GET", "POST"];
  const hints = operationInputHints(root, methods.map(method => ({ method, path })));
  expect(Object.keys(hints)).toEqual(["GET /api/example", "POST /api/example", "PUT /api/example"]);
  expect(hints).toEqual({
    "GET /api/example": { query: "{ limit?: number } | { name: string }" },
    "POST /api/example": {
      body: '{ changes: ({ id: string; labels: string[]; op: "label" } | { id: string; op: "remove" })[]; dryRun?: boolean }',
      query: "{ limit?: number }",
    },
    "PUT /api/example": { query: '{ "tag-id"?: string[] }' },
  });
});
