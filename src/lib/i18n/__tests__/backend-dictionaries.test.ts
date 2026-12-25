// @vitest-environment node
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it } from "vitest";

import * as backend from "../dictionaries/backend-services";

it("includes every backend domain exactly once with matching Chinese and English keys", async () => {
  const files = readdirSync(join(__dirname, "../dictionaries/backend")).filter(file => file.endsWith(".ts"));
  const merged = { zh: {}, en: {} };
  for (const file of files) {
    const name = basename(file, ".ts");
    const domain: typeof backend = await import(`../dictionaries/backend/${name}.ts`);
    const keys = Object.keys(domain.zh);
    expect(keys.sort(), file).toEqual(Object.keys(domain.en).sort());
    expect(keys.filter(key => Object.hasOwn(merged.zh, key)), `Duplicate keys in ${file}`).toEqual([]);
    Object.assign(merged.zh, domain.zh);
    Object.assign(merged.en, domain.en);
  }
  expect(merged.zh).toEqual(backend.zh);
  expect(merged.en).toEqual(backend.en);
});
