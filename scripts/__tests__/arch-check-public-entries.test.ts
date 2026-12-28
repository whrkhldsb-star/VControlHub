// @vitest-environment node
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { measure, scanFiles } from "../arch/measure";
import { compareToBaseline, toBaseline } from "../arch/ratchet";

function metricsFor(consumers: Record<string, string>) {
  const sources: Record<string, string> = {
    "src/lib/storage/index.ts": 'export { sync } from "./sftp-sync";',
    "src/lib/storage/client.ts": 'export type { Driver } from "./drivers/types";',
    "src/lib/storage/agent.ts": 'export { pairFileShare } from "./agent-file-queue";',
    "src/lib/storage/agent-file-queue.ts": "export function pairFileShare() {}",
    "src/lib/storage/drivers/types.ts": 'export type Driver = "LOCAL";',
    "src/lib/storage/sftp-sync.ts": "export function sync() {}",
    ...consumers,
  };
  const { files, allPaths } = scanFiles(Object.keys(sources), path => sources[path]!);
  return measure(files, allPaths);
}

async function startupInputs(...entryPoints: string[]) {
  const { metafile } = await build({
    entryPoints, platform: "node", packages: "external", bundle: true, outdir: "out", write: false, metafile: true,
  });
  // esbuild also resolves deferred imports. Walk only the modules evaluated on initial load.
  const loaded = new Set(entryPoints);
  for (const file of loaded) {
    for (const dependency of metafile.inputs[file]!.imports) {
      if (!dependency.external && dependency.kind !== "dynamic-import") loaded.add(dependency.path);
    }
  }
  return loaded;
}

describe("domain public entries", () => {
  it("allows storage entries and recognises single-source public modules as stable APIs", () => {
    const { metrics } = toBaseline(metricsFor({
      "src/lib/files/list.ts": 'import { sync } from "@/lib/storage";',
      "src/components/form.tsx": 'import type { Driver } from "@/lib/storage/client";',
      "src/app/api/pair/route.ts": 'import { pairFileShare } from "@/lib/storage/agent";',
      "src/lib/webdav/read.ts": 'import "../storage/index.js";',
    }));
    expect(metrics["layers.privateDomainImports"]?.value).toBe(0);
    expect(metrics["hygiene.undatedReexportShims"]?.value).toBe(0);
  });

  it("counts private imports across domains, including relative, lazy and erased references", () => {
    const { metrics } = toBaseline(metricsFor({
      "src/lib/files/list.ts": 'import { sync } from "@/lib/storage/sftp-sync"; void import("../storage/sftp-sync.js");',
      "src/app/page.tsx": 'type Driver = import("@/lib/storage/drivers/types").Driver;',
    }));
    expect(metrics["layers.privateDomainImports"]).toMatchObject({
      gate: "capped", value: 3,
      items: {
        "src/lib/files/list.ts -> src/lib/storage/sftp-sync.ts": 2,
        "src/app/page.tsx -> src/lib/storage/drivers/types.ts": 1,
      },
    });
  });

  it("allows internal storage imports and leaves unregistered domains alone", () => {
    const { metrics } = toBaseline(metricsFor({
      "src/lib/storage/drivers/sftp.ts": 'import "../sftp-sync"; import type { Driver } from "@/lib/storage/drivers/types";',
      "src/lib/files/list.ts": 'import "../other/helpers";',
    }));
    expect(metrics["layers.privateDomainImports"]?.value).toBe(0);
  });

  it("rejects a new bypass even when another consumer adopts the public entry", () => {
    const baseline = toBaseline(metricsFor({ "src/lib/files/list.ts": 'import "@/lib/storage/sftp-sync";' }));
    const current = metricsFor({
      "src/lib/files/list.ts": 'import "@/lib/storage";',
      "src/lib/webdav/read.ts": 'import "@/lib/storage/sftp-sync";',
    });
    expect(compareToBaseline(current, baseline).regressions).toContainEqual({
      metric: "layers.privateDomainImports",
      message: "new: src/lib/webdav/read.ts -> src/lib/storage/sftp-sync.ts (1)",
    });
  });

  it("requires an existing entry and a production caller outside its domain", () => {
    const { metrics } = toBaseline(metricsFor({
      "src/lib/files/list.ts": 'void import("../storage/index.js");',
      "src/components/form.tsx": 'import type { Driver } from "@/lib/storage/client";',
      "src/lib/storage/local.ts": 'import "./agent";',
      "src/app/page.test.ts": 'import "@/lib/storage/agent";',
      "src/app/page.tsx": 'import "@/lib/storage/staging-paths.ts";',
    }));
    const unused = metrics["layers.unusedDomainEntries"]!.items;
    expect(unused["src/lib/storage/index.ts"]).toBeUndefined();
    expect(unused["src/lib/storage/client.ts"]).toBeUndefined();
    expect(unused["src/lib/storage/agent.ts"]).toBe(1);
    expect(unused["src/lib/storage/staging-paths.ts"]).toBe(1);
  });

  it("flags an entry when its last external caller drops the import", () => {
    const baseline = toBaseline(metricsFor({ "src/app/page.tsx": 'import "@/lib/storage/agent";' }));
    const current = metricsFor({ "src/app/page.tsx": "export default function Page() {}" });
    expect(compareToBaseline(current, baseline).regressions).toContainEqual({
      metric: "layers.unusedDomainEntries",
      message: "new: src/lib/storage/agent.ts",
    });
  });

  it("bundles the storage client entry for browsers without the server registry", async () => {
    const { metafile } = await build({
      entryPoints: ["src/lib/storage/client.ts"], platform: "browser", bundle: true, write: false, metafile: true,
    });
    const inputs = Object.keys(metafile.inputs);
    expect(inputs).not.toContain("src/lib/storage/index.ts");
    expect(inputs).not.toContain("src/lib/storage/drivers/index.ts");
  });

  it("keeps the driver registry out of file Agent and staging consumers", async () => {
    const inputs = await startupInputs(
      "src/app/api/storage/nodes/[id]/pair/route.ts", "src/app/api/agent/v1/files/route.ts",
      "src/lib/server/agent/identity.ts", "src/lib/upload/staging.ts", "src/lib/files/content-search-rules.ts",
    );
    expect(inputs).toContain("src/lib/storage/agent.ts");
    expect(inputs).toContain("src/lib/storage/staging-paths.ts");
    expect(inputs).not.toContain("src/lib/storage/index.ts");
    expect(inputs).not.toContain("src/lib/storage/drivers/index.ts");
  });

  it("loads approval policy for a command preview without dispatch, recovery or output processing", async () => {
    const inputs = await startupInputs("src/app/api/commands/preview/route.ts");
    expect(inputs).toContain("src/lib/command/preview.ts");
    expect(inputs).toContain("src/lib/command/approval-policy-settings.ts");
    for (const name of ["service", "service-execution", "service-recovery", "service-ssh", "output-masker-settings"]) {
      expect(inputs).not.toContain(`src/lib/command/${name}.ts`);
    }
  });

  it("can wire command outcomes for a web process without importing the worker fleet", async () => {
    const inputs = await startupInputs("src/lib/composition/command-outcomes.ts");
    expect(inputs).toContain("src/lib/ai/command-outcomes.ts");
    expect(inputs).toContain("src/lib/command/outcome-hooks.ts");
    for (const domain of ["ai", "command", "scheduled-task", "deployment"]) {
      expect(inputs).not.toContain(`src/lib/${domain}/service.ts`);
    }
    expect(inputs).not.toContain("src/lib/command/index.ts");
    expect(inputs).not.toContain("src/lib/composition/worker-startup.ts");
    expect(inputs).not.toContain("src/lib/composition/worker-registry.ts");
  });
});
