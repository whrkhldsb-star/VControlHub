// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

// The database test finds envelopes in the rows its writers create. Also catch a new writer that the
// fixtures do not call yet, including another seal in a file that already stores a credential.
const sealingFunctions = new Set([
  "encrypt", "encryptJsonCredentials", "encryptCredentials", "encryptServerPassword", "encryptSshPrivateKey",
  "encryptWebdavConfig", "encryptWebDavConfig", "sealTwoFactorSecret", "createTwoFactorRecoveryCodes",
  "sealIncomingServerPassword", "sealIncomingSecret", "encodeSyncRun", "toStoredValue",
]);

function seals(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const names = new Set(sealingFunctions);
  let count = 0;
  function visit(node: ts.Node) {
    if (ts.isImportSpecifier(node) && node.propertyName && sealingFunctions.has(node.propertyName.text)) names.add(node.name.text);
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
      if (ts.isIdentifier(callee) && names.has(callee.text)) count++;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return count;
}

it("accounts for each sealing call in the stores exercised by rotate-stored-secrets.integration.test.ts", () => {
  const writers: Record<string, number> = {};
  const candidate = new RegExp(`\\b(?:${[...sealingFunctions].join("|")})\\b`);
  for (const root of ["src", "scripts", "prisma"]) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = root + "/" + path.replaceAll("\\", "/");
      if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.|\/(__tests__|test|generated)\//.test(file)) continue;
      const source = readFileSync(file, "utf8");
      if (!candidate.test(source)) continue;
      const count = seals(file, source);
      if (count) writers[file] = count;
    }
  }
  expect(writers, "Cover new stores in ROTATION_COLUMNS and the database test before recording their writers here").toEqual({
    "scripts/lib/stored-secrets.ts": 4,
    "src/app/api/auth/2fa/recovery-codes/route.ts": 1,
    "src/lib/ai/provider-crud.ts": 2,
    "src/lib/auth/two-factor-recovery.ts": 1,
    "src/lib/auth/two-factor-registration.ts": 2,
    "src/lib/auth/two-factor-secret.ts": 1,
    "src/lib/cost/cloud-billing/service.ts": 1,
    "src/lib/crypto/json-credentials.ts": 1,
    "src/lib/crypto/service.ts": 2,
    "src/lib/itsm/service-connections.ts": 2,
    "src/lib/itsm/service-internals.ts": 1,
    "src/lib/job/service-queue.ts": 1,
    "src/lib/quick-service/install-reveal.ts": 1,
    "src/lib/server/profiles/create-linux.ts": 1,
    "src/lib/server/profiles/ssh-preflight.ts": 1,
    "src/lib/server/profiles/update-linux.ts": 2,
    "src/lib/server/service-profiles-windows.ts": 4,
    "src/lib/server/ssh-keys.ts": 1,
    "src/lib/settings/service.ts": 3,
    "src/lib/ssh/ssh-key-crypto.ts": 3,
    "src/lib/storage/node-config.ts": 1,
    "src/lib/storage/node-update.ts": 1,
    "src/lib/storage/service-nodes.ts": 1,
    "src/lib/storage/webdav-credentials.ts": 1,
    "src/lib/sync/run-receipt.ts": 2,
    "src/lib/sync/runtime-recovery.ts": 1,
    "src/lib/sync/service-runtime.ts": 3,
    "src/lib/system/import-executors-config.ts": 2,
    "src/lib/system/import-executors-infrastructure.ts": 2,
    "src/lib/system/import-executors-rbac.ts": 1,
    "src/lib/system/import-ssh-keys.ts": 1,
  });
});
