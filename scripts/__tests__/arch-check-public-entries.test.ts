// @vitest-environment node
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { measure, scanFiles } from "../arch/measure";
import { compareToBaseline, toBaseline } from "../arch/ratchet";

function metricsFor(consumers: Record<string, string>) {
  const sources: Record<string, string> = {
    "src/lib/storage/index.ts": 'export { sync } from "./sftp-sync";',
    "src/lib/storage/client.ts": 'export type { Driver } from "./drivers/types";',
    "src/lib/storage/drivers/types.ts": 'export type Driver = "LOCAL";',
    "src/lib/storage/sftp-sync.ts": "export function sync() {}",
    ...consumers,
  };
  const { files, allPaths } = scanFiles(Object.keys(sources), path => sources[path]!);
  return measure(files, allPaths);
}

describe("domain public entries", () => {
  it("allows both storage entries and recognises single-source public modules as stable APIs", () => {
    const { metrics } = toBaseline(metricsFor({
      "src/lib/files/list.ts": 'import { sync } from "@/lib/storage";',
      "src/components/form.tsx": 'import type { Driver } from "@/lib/storage/client";',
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

  it("bundles the storage client entry for browsers without the server registry", async () => {
    const { metafile } = await build({
      entryPoints: ["src/lib/storage/client.ts"], platform: "browser", bundle: true, write: false, metafile: true,
    });
    const inputs = Object.keys(metafile.inputs);
    expect(inputs).not.toContain("src/lib/storage/index.ts");
    expect(inputs).not.toContain("src/lib/storage/drivers/index.ts");
  });
});
