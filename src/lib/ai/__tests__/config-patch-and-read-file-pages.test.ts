/**
 * Fable UX audit, wave 2A — regression tests for the AI assistant findings.
 *
 *   S1-P1-1  modify_config could overwrite real secrets with the literal "[REDACTED]", and the masked diff hid it
 *   S1-P1-2  read_file returned the last 100 lines with no marker, while modify_config needs the whole file
 *   S1-P1-3  Auto mode ran almost nothing a model writes: every chain, and every curl, was high risk
 *   S1-P1-4  the model was never told what its mode permits, nor today's date and time zone
 *   S1-P1-5  a card in Auto / Full auto did not say why it was not run; a pinned server's policy ceiling was invisible
 *   S1-P1-6  answers after a tool ran did not stream (covered with the stream in ai/__tests__/chat-orchestrator.test.ts)
 *   S1-P1-7  pre-upgrade replies and replies after a server was deleted were blanked for good, with no explanation
 *   S1-P2-1  /continue answered 409 after an aborted stream left its marker (server side: chat-orchestrator.test.ts)
 *   S1-P2-2  auto-continue stopped after three steps although each had been confirmed by the user
 *   S1-P2-3  create_automation_task and deploy_docker were critical whatever they ran
 *   S1-P2-8  the model saw the start of a long output, the operator its end
 *   S1-P2-9  knowledge: duplicates, no editing, no disabling, "all customers" could not create, noisy retrieval
 *   S1-P2-10 server tools were off in every new conversation
 *   polish   null optional arguments, readable results, provider 4xx reasons, rollback by approvers, ...
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    aiConversation: model(), aiHostedAction: model(), aiMessage: model(), aiProvider: model(), server: model(),
    knowledgeBase: model(), knowledgeDocument: model(), knowledgeChunk: model(), setting: model(),
    approvalPolicyOverride: model(), team: model(),
  };
});
const transport = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/ai/hosted-transport", () => ({ runHostedServerCommand: transport.run }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: vi.fn(), cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn(), runPlaybook: vi.fn(), reconcileTerminalPlaybookJobs: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({ listScheduledTasks: vi.fn(), createScheduledTask: vi.fn(), computeNextRun: vi.fn() }));
import { approvalDetails, configPreviewOf, summarizeActionResult } from "@/app/ai/ai-hosted-action-utils";
import { sanitizeToolCallsForProvider } from "@/lib/ai/chat-message-payload";
import { requiresConfigExplicitAck } from "@/lib/ai/config-write-policy";
import {
  buildCommand,
  buildConfigProbeCommand,
  CONFIG_PROBE_MARKER,
  containsRedactionPlaceholder,
  normalizeConfigContentForWrite,
  normalizeConfigPatchEdits,
  normalizeReadFileRange,
  parseReadFileOutput,
  READ_FILE_META_MARKER,
} from "@/lib/ai/hosted-command-builder";
import {
  configLineDigest,
  detectSecretLineChange,
  prepareConfigChange,
  renderConfigPatchDiff,
  secretBearingLines,
} from "@/lib/ai/hosted-config-change";
import { HostedNonDisclosingError, HostedServerDisclosureError } from "@/lib/ai/hosted-helpers";
import { readFileToolData } from "@/lib/ai/hosted-service";
import { getOpenAIToolsFormat, getToolByName } from "@/lib/ai/hosted-tools";

type Row = Record<string, unknown>;

beforeEach(() => {
  vi.resetAllMocks();
});

/* ── S1-P1-1 ────────────────────────────────────────────────────────── */

describe("S1-P1-1 a redaction placeholder is never written into a config file", () => {
  it.each(["[REDACTED]", "[REDACTED_TOKEN]", "[REDACTED PRIVATE KEY]", "[REDACTED_CONFIG_CONTENT]", "***REDACTED***", "<redacted>"])(
    "recognizes %s",
    (placeholder) => {
      expect(containsRedactionPlaceholder(`DB_PASSWORD=${placeholder}\n`)).toBe(true);
      expect(normalizeConfigContentForWrite(`listen 80;\nsecret ${placeholder};\n`)).toBeNull();
      expect(buildCommand("modify_config", { configPath: "/etc/app/app.conf", content: `x=${placeholder}`, changeId: "cfg_0123456789abcdef" })).toBeNull();
    },
  );

  it("leaves ordinary content alone", () => {
    for (const text of ["listen 80;", "# redacted for brevity", "password_file=/run/keys/db", "[section]\nkey=value"]) {
      expect(containsRedactionPlaceholder(text)).toBe(false);
    }
    expect(normalizeConfigContentForWrite("listen 80;")).toBe("listen 80;\n");
  });

  it("refuses the proposal with an answer the model can act on, before anything reaches the server", async () => {
    const proposal = prepareConfigChange({
      args: { configPath: "/etc/app/app.conf", content: "DB_PASSWORD=[REDACTED]\nPORT=8080\n" },
      server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
    });
    await expect(proposal).rejects.toBeInstanceOf(HostedNonDisclosingError);
    await expect(proposal).rejects.toThrow(/patch_config/);
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("offers patch_config: targeted replacements stored as the same modify_config action", () => {
    const tool = getToolByName("patch_config")!;
    expect(tool).toMatchObject({ actionType: "modify_config", autoApproved: false });
    expect((tool.parameters.required as string[])).toEqual(["configPath", "edits", "reason"]);
    expect(getOpenAIToolsFormat("ASSISTED").map((entry) => entry.function.name)).toContain("patch_config");
    // Plan-only still offers no direct change tool.
    expect(getOpenAIToolsFormat("PLAN_ONLY").map((entry) => entry.function.name)).not.toContain("patch_config");
  });

  it("validates the replacements of a patch", () => {
    expect(normalizeConfigPatchEdits([{ oldText: "port=80", newText: "port=8080" }])).toEqual({ edits: [{ oldText: "port=80", newText: "port=8080" }] });
    expect(normalizeConfigPatchEdits("x")).toEqual({ refusal: "shape" });
    expect(normalizeConfigPatchEdits([])).toEqual({ refusal: "count" });
    expect(normalizeConfigPatchEdits(Array.from({ length: 21 }, (_, i) => ({ oldText: `a${i}`, newText: "b" })))).toEqual({ refusal: "count" });
    expect(normalizeConfigPatchEdits([{ oldText: "", newText: "b" }])).toEqual({ refusal: "empty_old" });
    expect(normalizeConfigPatchEdits([{ oldText: "a", newText: "a" }])).toEqual({ refusal: "noop" });
    expect(normalizeConfigPatchEdits([{ oldText: "a", newText: "b", extra: 1 }])).toEqual({ refusal: "shape" });
    expect(normalizeConfigPatchEdits([{ oldText: "PASSWORD=[REDACTED]", newText: "PASSWORD=x" }])).toEqual({ refusal: "placeholder" });
    expect(normalizeConfigPatchEdits([{ oldText: "a", newText: "token [REDACTED_TOKEN]" }])).toEqual({ refusal: "placeholder" });
    expect(normalizeConfigPatchEdits([{ oldText: "a", newText: "b".repeat(9000) }])).toEqual({ refusal: "too_long" });
  });

  it("builds a patch as a write that carries the replacements, never a whole content, and pins the reviewed result", () => {
    const base = { configPath: "/etc/app/app.conf", changeId: "cfg_0123456789abcdef", expectedBeforeSha256: "a".repeat(64) };
    const patch = buildCommand("modify_config", { ...base, edits: [{ oldText: "port=80", newText: "port=8080" }], patchAfterSha256: "b".repeat(64) })!;
    const whole = buildCommand("modify_config", { ...base, content: "port=8080\n" })!;
    expect(patch).toMatch(/^python3 -I -c '/);
    expect(patch).toContain("patch_no_match");
    expect(patch.endsWith(` cfg_0123456789abcdef 0 '${"b".repeat(64)}'`)).toBe(true);
    // The whole-content program does not carry the patch step (it keeps every character for the content).
    expect(whole).not.toContain("patch_no_match");
    expect(whole.endsWith(" cfg_0123456789abcdef 0")).toBe(true);
    // A patch and a whole content never travel together, and a patch of placeholders builds nothing.
    expect(buildCommand("modify_config", { ...base, content: "x", edits: [{ oldText: "a", newText: "b" }] })).toBeNull();
    expect(buildCommand("modify_config", { ...base, edits: [{ oldText: "k=[REDACTED]", newText: "k=1" }] })).toBeNull();
    // A file that was never read for a preview (protected, or the probe failed) has no result to pin.
    expect(buildCommand("modify_config", { ...base, edits: [{ oldText: "a", newText: "b" }] })!.endsWith(" '*'")).toBe(true);
  });

  it("hands the probe the patch and a nonce, and never reads a protected file", () => {
    const probe = buildConfigProbeCommand("/etc/app/app.conf", { nonce: "abcdef0123456789", edits: [{ oldText: "a", newText: "b" }] })!;
    expect(probe).toMatch(/ '\/etc\/app\/app\.conf' 'abcdef0123456789' [A-Za-z0-9+/=]+$/);
    expect(buildConfigProbeCommand("/etc/app/app.conf", { nonce: "abcdef0123456789" })!.endsWith(" abcdef0123456789")).toBe(true);
    expect(buildConfigProbeCommand("/srv/app/.env", { nonce: "abcdef0123456789" })).toBeNull();
  });

  it("withholds the replacements of a patch from the stored and replayed tool call, like a whole content", () => {
    const [call] = sanitizeToolCallsForProvider([{ id: "c1", type: "function", function: { name: "patch_config", arguments: JSON.stringify({ configPath: "/etc/app/app.conf", edits: [{ oldText: "TOKEN=a", newText: "TOKEN=s3cret-value" }], reason: "rotate" }) } }]);
    const args = JSON.parse(call!.function.arguments) as Row;
    expect(args).toMatchObject({ configPath: "/etc/app/app.conf", edits: "[REDACTED_CONFIG_CONTENT]", editCount: 1, reason: "rotate" });
    expect(call!.function.arguments).not.toContain("s3cret-value");
  });

  describe("a masked diff can no longer hide that a secret line changes", () => {
    const nonce = "abcdef0123456789";
    const beforeText = "listen=80\nDB_PASSWORD=hunter2secret\nname=app\n";

    it("computes the same line digest as the probe program (fixed vector)", () => {
      // Produced by the remote program for this nonce and line: the two sides must never drift apart.
      expect(configLineDigest(nonce, "DB_PASSWORD=hunter2secret")).toBe("711f38985563ed31b98f");
    });

    it("finds secret-bearing lines, including every line of a private key block", () => {
      const text = "a=1\nAPI_KEY=abcd1234efgh\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nb=2\n";
      expect(secretBearingLines(text).map((entry) => entry.line)).toEqual([2, 3, 4, 5]);
    });

    it("reports a changed, a removed and an added secret line, and nothing when secrets are untouched", () => {
      const before: Array<[number, string]> = [[2, configLineDigest(nonce, "DB_PASSWORD=hunter2secret")]];
      expect(detectSecretLineChange({ nonce, before, after: "listen=8080\nDB_PASSWORD=hunter2secret\nname=app\n" })).toBeNull();
      // Moved, not changed.
      expect(detectSecretLineChange({ nonce, before, after: "name=app\nlisten=80\nDB_PASSWORD=hunter2secret\n" })).toBeNull();
      expect(detectSecretLineChange({ nonce, before, after: "listen=80\nDB_PASSWORD=somethingelse1\nname=app\n" })).toEqual({ modified: 1, lines: [2], added: 1 });
      expect(detectSecretLineChange({ nonce, before, after: "listen=80\nname=app\n" })).toEqual({ modified: 1, lines: [2], added: 0 });
      expect(detectSecretLineChange({ nonce, before, after: `${beforeText}NEW_SECRET=abcd1234\n` })).toEqual({ modified: 0, lines: [], added: 1 });
      // Secret lines the probe could not list are never reported as untouched.
      expect(detectSecretLineChange({ nonce, before, beforeCount: 3, after: beforeText })).toMatchObject({ modified: 2 });
    });

    it("flags the overwrite on the preview although the masked diff shows no difference, and never runs it unattended", async () => {
      const masked = Buffer.from("listen=80\nDB_PASSWORD=[REDACTED]\nname=app\n").toString("base64");
      transport.run.mockImplementation(async ({ command }: { command: string }) => {
        const usedNonce = command.trim().split(" ").at(-1)!;
        return { ok: true, transport: "ssh", result: { exitCode: 0, stderr: "", stdout: `${CONFIG_PROBE_MARKER} ${JSON.stringify({
          ok: true, exists: true, size: 44, sha256: "c".repeat(64), masked: true, content: masked, lines: 3,
          secret: [[2, configLineDigest(usedNonce, "DB_PASSWORD=hunter2secret")]], secretCount: 1,
        })}\n` } };
      });
      const prepared = await prepareConfigChange({
        args: { configPath: "/etc/app/app.conf", content: "listen=80\nDB_PASSWORD=overwritten99\nname=app\n" },
        server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
      });
      // Both sides mask to the same text: the diff alone says nothing changed.
      expect(prepared.preview.diff ?? "").not.toContain("overwritten99");
      expect(prepared.preview.diff ?? "").not.toMatch(/^[-+]DB_PASSWORD/m);
      expect(prepared.preview.secretChange).toEqual({ modified: 1, lines: [2], added: 1 });
      const params = { configPath: "/etc/app/app.conf", expectedBeforeSha256: prepared.expectedBeforeSha256, configPreview: prepared.preview };
      expect(requiresConfigExplicitAck("modify_config", params)).toBe(true);
      expect(requiresConfigExplicitAck("modify_config", { ...params, configPreview: { ...prepared.preview, secretChange: undefined } })).toBe(false);
      // The page reads it back from the card.
      expect(configPreviewOf({ configPreview: prepared.preview })?.secretChange).toEqual({ modified: 1, lines: [2], added: 1 });
    });
  });

  describe("patch_config against the real file", () => {
    const edits = [{ oldText: "DB_PASSWORD=old-password", newText: "DB_PASSWORD=new-password-1" }, { oldText: "port=80\n", newText: "port=8080\n" }];
    const answer = (patch: Row) => ({ ok: true, transport: "ssh", result: { exitCode: 0, stderr: "", stdout: `${CONFIG_PROBE_MARKER} ${JSON.stringify({
      ok: true, exists: true, size: 60, sha256: "c".repeat(64), masked: true, content: "", lines: 30, secret: [], secretCount: 1, patch,
    })}\n` } });

    it("reviews the replacements as a diff, pins before and after, and says when a secret line is touched", async () => {
      transport.run.mockResolvedValue(answer({ ok: true, afterSha256: "d".repeat(64), afterLines: 30, at: [12, 3], secretModified: [12], secretModifiedCount: 1, secretAdded: 1 }));
      const prepared = await prepareConfigChange({
        args: { configPath: "/etc/app/app.conf", edits }, server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
      });
      expect(prepared).toMatchObject({ expectedBeforeSha256: "c".repeat(64), patchAfterSha256: "d".repeat(64), edits });
      expect(prepared.preview).toMatchObject({ status: "diff", mode: "patch", beforeSha256: "c".repeat(64), afterSha256: "d".repeat(64), added: 2, removed: 2, secretChange: { modified: 1, lines: [12], added: 1 } });
      // The hunks name where each replacement lands; secrets are masked on both sides.
      expect(prepared.preview.diff).toContain("@@ -12,1 +12,1 @@ edit 1/2");
      expect(prepared.preview.diff).toContain("-DB_PASSWORD=[REDACTED]");
      expect(prepared.preview.diff).toContain("+port=8080");
      expect(prepared.preview.diff).not.toContain("new-password-1");
      // The probe was given the replacements to apply on the server.
      expect(String(transport.run.mock.lastCall![0].command)).toMatch(/' [A-Za-z0-9+/=]{20,}$/);
    });

    it("answers a replacement that does not match exactly once as a fact bound to the server", async () => {
      transport.run.mockResolvedValue(answer({ ok: false, index: 1, error: "ambiguous", count: 3 }));
      const proposal = prepareConfigChange({
        args: { configPath: "/etc/app/app.conf", edits }, server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
      });
      await expect(proposal).rejects.toBeInstanceOf(HostedServerDisclosureError);
      await expect(proposal).rejects.toThrow(/replacement 2 occurs 3 times/);
      transport.run.mockResolvedValue(answer({ ok: false, index: 0, error: "no_match", count: 0 }));
      await expect(prepareConfigChange({
        args: { configPath: "/etc/app/app.conf", edits }, server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
      })).rejects.toThrow(/replacement 1 was not found/);
    });

    it("shows a protected file's replacements without reading it, and still needs the explicit acknowledgement", async () => {
      const prepared = await prepareConfigChange({
        args: { configPath: "/srv/app/.env", edits: [{ oldText: "PORT=80", newText: "PORT=8080" }] },
        server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
      });
      expect(transport.run).not.toHaveBeenCalled();
      expect(prepared).toMatchObject({ protected: true, expectedBeforeSha256: "*" });
      expect(prepared.patchAfterSha256).toBeUndefined();
      expect(prepared.preview).toMatchObject({ status: "protected", mode: "patch", notice: "protected_not_read" });
      expect(prepared.preview.diff).toContain("+PORT=8080");
      expect(requiresConfigExplicitAck("modify_config", { configPath: "/srv/app/.env", configPreview: prepared.preview })).toBe(true);
    });

    it("renders a deletion and multi-line replacements", () => {
      const diff = renderConfigPatchDiff("/etc/app/app.conf", [{ oldText: "a\nb\n", newText: "" }, { oldText: "x", newText: "y\nz" }], [4, 9]);
      expect(diff).toMatchObject({ added: 2, removed: 3, truncated: false });
      expect(diff.diff).toBe("--- a/etc/app/app.conf\n+++ b/etc/app/app.conf\n@@ -4,2 +4,0 @@ edit 1/2\n-a\n-b\n@@ -9,1 +9,2 @@ edit 2/2\n-x\n+y\n+z\n");
    });

    it("shows the replacements on a card that has no diff", () => {
      const rows = approvalDetails("modify_config", { configPath: "/etc/app/app.conf", edits: [{ oldText: "a", newText: "b" }], reason: "r" });
      expect(rows.find((row) => row.labelKey === "aiPage.approvalConfigEdits")?.value).toBe("- a\n+ b");
    });
  });
});

/* ── S1-P1-2 ────────────────────────────────────────────────────────── */

describe("S1-P1-2 read_file returns pages that say what they are", () => {
  it("reads from the first line by default, a page from a line, or the end of the file: never a silent tail", () => {
    expect(normalizeReadFileRange({})).toEqual({ startLine: 1, limit: 1000, tail: 0 });
    expect(normalizeReadFileRange({ startLine: 401, limit: 200 })).toEqual({ startLine: 401, limit: 200, tail: 0 });
    // The other names the finding suggested are accepted too.
    expect(normalizeReadFileRange({ offset: 50, head: 10 })).toEqual({ startLine: 50, limit: 10, tail: 0 });
    expect(normalizeReadFileRange({ tail: 100 })).toEqual({ startLine: 1, limit: 1000, tail: 100 });
    expect(normalizeReadFileRange({ tail: 100, startLine: 5 })).toBeNull();
    expect(normalizeReadFileRange({ startLine: 0 })).toBeNull();
    expect(normalizeReadFileRange({ limit: 5000 })).toBeNull();
    expect(normalizeReadFileRange({ tail: 1.5 })).toBeNull();
    const command = buildCommand("read_file", { filePath: "/etc/nginx/nginx.conf", startLine: 401, limit: 200 })!;
    expect(command).toMatch(/'\/etc\/nginx\/nginx\.conf' file python3 -I -c '[\s\S]*' 401 200 0 12000$/);
    expect(command).not.toContain("tail -n");
    expect(buildCommand("read_file", { filePath: "/etc/shadow" })).toBeNull();
  });

  it("offers the range parameters to the model and describes the result", () => {
    const tool = getToolByName("read_file")!;
    expect(Object.keys(tool.parameters.properties as Row)).toEqual(expect.arrayContaining(["filePath", "startLine", "limit", "tail"]));
    expect(tool.description).toMatch(/totalLines/);
    expect(tool.description).toMatch(/truncated/);
  });

  it("splits the header from the content, and a file cannot forge the header", () => {
    const meta = { totalLines: 2500, startLine: 1, endLine: 1000, returnedLines: 1000, moreBefore: false, moreAfter: true, lineCut: false, truncated: true, sizeBytes: 23893 };
    const parsed = parseReadFileOutput(`${READ_FILE_META_MARKER} ${JSON.stringify(meta)}\nline 1\n${READ_FILE_META_MARKER} {"truncated":false}\n`);
    expect(parsed.meta).toEqual(meta);
    // The second marker is content: the header is only ever the first line.
    expect(parsed.content).toBe(`line 1\n${READ_FILE_META_MARKER} {"truncated":false}\n`);
    expect(parseReadFileOutput("no header\n")).toEqual({ meta: null, content: "no header\n" });
  });

  it("tells the model the total, the returned range and whether it has the whole file", () => {
    const header = (meta: Row) => `${READ_FILE_META_MARKER} ${JSON.stringify(meta)}\n`;
    const page = readFileToolData(`${header({ totalLines: 2500, startLine: 1, endLine: 1000, returnedLines: 1000, moreBefore: false, moreAfter: true, lineCut: false, truncated: true, sizeBytes: 23893 })}a\nDB_PASSWORD=hunter2secret\n`);
    expect(page).toMatchObject({ totalLines: 2500, returnedRange: { startLine: 1, endLine: 1000 }, truncated: true, nextStartLine: 1001, returnedLines: 1000 });
    // Secrets are masked in what the model reads.
    expect(page.content).toBe("a\nDB_PASSWORD=[REDACTED]\n");
    const whole = readFileToolData(`${header({ totalLines: 2, startLine: 1, endLine: 2, returnedLines: 2, moreBefore: false, moreAfter: false, lineCut: false, truncated: false, sizeBytes: 4 })}a\nb\n`);
    expect(whole).toMatchObject({ totalLines: 2, returnedRange: { startLine: 1, endLine: 2 }, truncated: false });
    expect(whole).not.toHaveProperty("nextStartLine");
    expect(readFileToolData(header({ binary: true, sizeBytes: 9 }))).toMatchObject({ binary: true, content: "", truncated: false });
    // An answer without its header never passes for a whole file.
    expect(readFileToolData("raw text")).toMatchObject({ truncated: true, extentUnknown: true, content: "raw text" });
  });

  it("shows a read_file result as a range in history", () => {
    const summary = summarizeActionResult({
      actionType: "read_file", params: JSON.stringify({ filePath: "/etc/hosts" }),
      result: JSON.stringify({ content: "127.0.0.1 localhost\n", totalLines: 40, returnedRange: { startLine: 1, endLine: 1 }, truncated: true, exitCode: 0 }),
    });
    expect(summary).toMatchObject({ command: "/etc/hosts", exitCode: 0, range: { startLine: 1, endLine: 1, totalLines: 40, truncated: true }, output: "127.0.0.1 localhost" });
  });

  const python = ["python3", "python"].find(bin => spawnSync(bin, ["-I", "--version"]).status === 0);
  it.skipIf(!python)("pages through a real file with the shipped program", ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "vch-read-page-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "input.txt");
    const command = buildCommand("read_file", { filePath: "/tmp/x.txt" })!;
    const program = command.slice(command.lastIndexOf(" python3 -I -c '") + " python3 -I -c '".length, command.lastIndexOf("' 1 1000 0 12000")).replace(/'\\''/g, "'");
    const input = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}\n`).join("");
    writeFileSync(file, input);
    const run = (args: string[]) => {
      // The deployed reader seeks back to the beginning after checking for binary content.
      const fd = openSync(file, "r");
      try {
        const result = spawnSync(python!, ["-I", "-c", program, ...args], { stdio: [fd, "pipe", "pipe"], encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return parseReadFileOutput(result.stdout);
      } finally {
        closeSync(fd);
      }
    };
    expect(run(["1", "1000", "0", "12000"]).meta).toMatchObject({ totalLines: 2500, startLine: 1, endLine: 1000, moreAfter: true, truncated: true });
    const page = run(["2400", "1000", "0", "12000"]);
    expect(page.meta).toMatchObject({ startLine: 2400, endLine: 2500, moreAfter: false, moreBefore: true, truncated: true });
    expect(page.content.startsWith("line 2400\n")).toBe(true);
    const tail = run(["1", "1000", "3", "12000"]);
    expect(tail.meta).toMatchObject({ startLine: 2498, endLine: 2500, truncated: true });
    expect(tail.content).toBe("line 2498\nline 2499\nline 2500\n");
    // The byte budget stops at whole lines.
    expect(run(["1", "5", "0", "20"])).toMatchObject({ content: "line 1\nline 2\n", meta: { endLine: 2, moreAfter: true } });
  });

  describe("a whole-file write from a partial read is held back", () => {
    const probe = (lines: number) => ({ ok: true, transport: "ssh", result: { exitCode: 0, stderr: "", stdout: `${CONFIG_PROBE_MARKER} ${JSON.stringify({
      ok: true, exists: true, size: 4000, sha256: "c".repeat(64), masked: true,
      content: Buffer.from(Array.from({ length: lines }, (_, i) => `key${i}=value\n`).join("")).toString("base64"), lines, secret: [], secretCount: 0,
    })}\n` } });
    const propose = (content: string, extra: Row = {}) => prepareConfigChange({
      args: { configPath: "/etc/app/app.conf", content, ...extra }, server: { id: "srv-1", teamId: "team-1" } as never, teamId: "team-1", access: {}, locale: "en",
    });
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `key${i}=changed\n`).join("");

    it("refuses content that drops more than half of a non-trivial file, naming both counts and the way out", async () => {
      transport.run.mockResolvedValue(probe(200));
      const refused = propose(lines(60));
      await expect(refused).rejects.toBeInstanceOf(HostedServerDisclosureError);
      await expect(refused).rejects.toThrow(/200 lines[\s\S]*only 60[\s\S]*allowTruncation: true/);
    });

    it("lets it through when truncation is acknowledged, when most of the file is kept, or when the file is small", async () => {
      transport.run.mockResolvedValue(probe(200));
      expect((await propose(lines(60), { allowTruncation: true })).preview).toMatchObject({ status: "diff", beforeLines: 200, afterLines: 60 });
      expect((await propose(lines(120))).preview.status).toBe("diff");
      transport.run.mockResolvedValue(probe(12));
      expect((await propose(lines(2))).preview.status).toBe("diff");
    });

    it("offers allowTruncation on modify_config only", () => {
      expect(Object.keys(getToolByName("modify_config")!.parameters.properties as Row)).toContain("allowTruncation");
      expect(Object.keys(getToolByName("patch_config")!.parameters.properties as Row)).not.toContain("allowTruncation");
    });
  });
});
