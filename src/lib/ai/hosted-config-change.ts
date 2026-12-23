/**
 * `modify_config` preview & result parsing.
 *
 * The preview is a read-only guarded probe over the direct Agent / SSH channel (never a CommandRequest): the
 * file is opened O_NOFOLLOW|O_NONBLOCK, must be a regular file of at most 512 KiB, and its digest becomes the
 * compare-and-swap value of the write. The unified diff is masked and stored on the action for the page only.
 *
 * SECURITY INVARIANT: the preview (the current file content and the diff) never enters the model's context. It
 * lives in `AiHostedAction.params.configPreview`, which is sent to the page (cards, live status) and never to
 * the provider; the tool messages the model reads carry only the pending/outcome summary.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { classifyConfigWritePath } from "@/lib/command";
import { maskCommandOutput, maskSecretsOnly } from "@/lib/command/output-masker";
import { BusinessError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { createUnifiedDiff } from "@/lib/text/unified-diff";

import { SHA256_HEX_REGEX } from "./config-write-policy";
import {
  buildConfigProbeCommand,
  CONFIG_PROBE_MARKER,
  CONFIG_RESULT_MARKER,
  containsRedactionPlaceholder,
  normalizeConfigContentForWrite,
  normalizeConfigPatchEdits,
  type ConfigPatchEdit,
} from "./hosted-command-builder";
import { HostedNonDisclosingError, HostedServerDisclosureError } from "./hosted-helpers";
import { runDirectServerCommand, type DirectChannelServer } from "@/lib/command/direct-channel";

export const CONFIG_PREVIEW_MAX_DIFF_CHARS = 24_000;

export type ConfigPreviewStatus = "diff" | "new_file" | "unchanged" | "protected" | "binary" | "unavailable";

/**
 * Lines holding a recognizable secret that the change touches. The diff shown to the reviewer is masked, and a
 * masked line looks the same before and after (`PASSWORD=[REDACTED]`): without this a change that overwrote a
 * secret showed no difference at all. Counts and line numbers only, never a value.
 */
export type ConfigSecretChange = {
  /** Secret-bearing lines of the current file that the new content no longer has (changed or removed). */
  modified: number;
  /** Their line numbers in the current file (at most 50). */
  lines: number[];
  /** Secret-bearing lines of the new content that the current file does not have. */
  added: number;
};

/** A file shorter than this is never held back as "drastically shorter". */
export const CONFIG_TRUNCATION_MIN_LINES = 20;
/** The new content must keep at least this share of the current file's lines, unless truncation is acknowledged. */
export const CONFIG_TRUNCATION_MIN_SHARE = 0.5;

/** What the confirmation card shows about a config change. Page-only; never sent to the model. */
export type ConfigPreviewV1 = {
  v: 1;
  status: ConfigPreviewStatus;
  path: string;
  protected: boolean;
  beforeSha256: string | null;
  afterSha256: string;
  diff: string | null;
  truncated: boolean;
  added: number;
  removed: number;
  /** Why there is no diff: `protected_not_read`, `binary`, `probe_failed`. */
  notice: string | null;
  /** `patch`: the diff lists the replacements of a `patch_config` call (no context lines); absent for a whole content. */
  mode?: "patch";
  /** Secret-bearing lines the change touches; absent when none (or when the file was never read). */
  secretChange?: ConfigSecretChange;
  /** Lines of the file before and after, when both are known. */
  beforeLines?: number;
  afterLines?: number;
};

export type PreparedConfigChange = {
  path: string;
  protected: boolean;
  /** Server-generated: names the backup directory and the temp file. */
  changeId: string;
  /** Compare-and-swap value of the write: a digest, `absent`, or `*`. */
  expectedBeforeSha256: string;
  preview: ConfigPreviewV1;
  /** `patch_config` only: the validated replacements, and the digest their reviewed result must have. */
  edits?: ConfigPatchEdit[];
  patchAfterSha256?: string;
};

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function newConfigChangeId(): string {
  return `cfg_${randomUUID().replace(/-/g, "")}`;
}

/** What the probe found when it applied a patch to the real file, on the server (never the content). */
export type ProbePatchAnswer =
  | { ok: true; afterSha256: string; afterLines: number; at: number[]; secretModified: number[]; secretModifiedCount: number; secretAdded: number }
  | { ok: false; index: number; error: "no_match" | "ambiguous"; count: number };

type ProbeAnswer =
  | { ok: true; exists: false }
  | { ok: true; exists: true; sha256: string; binary: true; size: number }
  | {
      ok: true; exists: true; sha256: string; binary?: false; content: string; masked?: boolean; size: number;
      /** Lines of the file, and keyed digests of its secret-bearing lines (`[line, digest]`), when the probe reports them. */
      lines?: number;
      secret?: Array<[number, string]>;
      secretCount?: number;
      patch?: ProbePatchAnswer;
    }
  | { ok: false; error: string };

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0) : [];
}

function parseProbePatch(raw: unknown): ProbePatchAnswer | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const patch = raw as Record<string, unknown>;
  if (patch.ok === true && typeof patch.afterSha256 === "string" && SHA256_HEX_REGEX.test(patch.afterSha256)) {
    const secretModified = numbers(patch.secretModified);
    return {
      ok: true,
      afterSha256: patch.afterSha256,
      afterLines: typeof patch.afterLines === "number" ? patch.afterLines : 0,
      at: numbers(patch.at),
      secretModified,
      secretModifiedCount: typeof patch.secretModifiedCount === "number" ? patch.secretModifiedCount : secretModified.length,
      secretAdded: typeof patch.secretAdded === "number" ? patch.secretAdded : 0,
    };
  }
  if (patch.ok === false && typeof patch.index === "number" && (patch.error === "no_match" || patch.error === "ambiguous")) {
    return { ok: false, index: patch.index, error: patch.error, count: typeof patch.count === "number" ? patch.count : 0 };
  }
  return undefined;
}

function lastMarkedLine(stdout: string | null | undefined, marker: string): Record<string, unknown> | null {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith(`${marker} `)) continue;
    try {
      const parsed: unknown = JSON.parse(line.slice(marker.length + 1));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseConfigProbeOutput(stdout: string | null | undefined): ProbeAnswer | null {
  const answer = lastMarkedLine(stdout, CONFIG_PROBE_MARKER);
  if (!answer) return null;
  if (answer.ok === true && answer.exists === false) return { ok: true, exists: false };
  if (
    answer.ok === true && answer.exists === true &&
    typeof answer.sha256 === "string" && SHA256_HEX_REGEX.test(answer.sha256)
  ) {
    const size = typeof answer.size === "number" ? answer.size : 0;
    if (answer.binary === true) {
      return { ok: true, exists: true, sha256: answer.sha256, binary: true, size };
    }
    if (typeof answer.content === "string") {
      const secret = Array.isArray(answer.secret)
        ? answer.secret.flatMap((entry): Array<[number, string]> =>
            Array.isArray(entry) && typeof entry[0] === "number" && typeof entry[1] === "string" ? [[entry[0], entry[1]]] : [])
        : undefined;
      const patch = parseProbePatch(answer.patch);
      return {
        ok: true,
        exists: true,
        sha256: answer.sha256,
        content: answer.content,
        ...(answer.masked === true ? { masked: true } : {}),
        size,
        ...(typeof answer.lines === "number" ? { lines: answer.lines } : {}),
        ...(secret ? { secret, secretCount: typeof answer.secretCount === "number" ? answer.secretCount : secret.length } : {}),
        ...(patch ? { patch } : {}),
      };
    }
  }
  if (answer.ok === false && typeof answer.error === "string") return { ok: false, error: answer.error };
  return null;
}

/** The structured trailer of a config write / restore (digests and the backup id, never content). */
export type ConfigResultTrailer = {
  ok: boolean;
  op: "write" | "restore" | string;
  status: string | null;
  error: string | null;
  path: string | null;
  protected: boolean;
  beforeSha256: string | null;
  afterSha256: string | null;
  backupId: string | null;
  restoredSha256: string | null;
  previousSha256: string | null;
};

function hexOrNull(value: unknown): string | null {
  return typeof value === "string" && SHA256_HEX_REGEX.test(value) ? value : null;
}

export function parseConfigResultTrailer(stdout: string | null | undefined): ConfigResultTrailer | null {
  const answer = lastMarkedLine(stdout, CONFIG_RESULT_MARKER);
  if (!answer || typeof answer.ok !== "boolean") return null;
  return {
    ok: answer.ok,
    op: typeof answer.op === "string" ? answer.op : "",
    status: typeof answer.status === "string" ? answer.status : null,
    error: typeof answer.error === "string" ? answer.error : null,
    path: typeof answer.path === "string" ? answer.path : null,
    protected: answer.protected === true,
    beforeSha256: hexOrNull(answer.beforeSha256),
    afterSha256: hexOrNull(answer.afterSha256),
    backupId: typeof answer.backupId === "string" ? answer.backupId : null,
    restoredSha256: hexOrNull(answer.restoredSha256),
    previousSha256: hexOrNull(answer.previousSha256),
  };
}

/** Probe answers that mean the write could never succeed: refused before any card is shown. */
const BLOCKING_PROBE_ERRORS = new Set([
  "symlinked_path",
  "not_regular_file",
  "hardlinked_file",
  "untrusted_target",
  "file_too_large",
]);

/** Lines of a text as an editor counts them: a final newline ends the last line, it does not start another. */
export function countTextLines(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * The lines of a text that hold a recognizable secret, as the probe finds them in the current file: a line the
 * masker changes, or a line of a PEM private key block.
 */
export function secretBearingLines(text: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  let pem = false;
  text.split("\n").forEach((line, index) => {
    const key = line.includes("PRIVATE KEY-----");
    const begin = key && line.includes("-----BEGIN");
    const end = key && line.includes("-----END");
    if (pem || begin || end || maskSecretsOnly(line) !== line) found.push({ line: index + 1, text: line });
    if (begin && !end) pem = true;
    else if (end) pem = false;
  });
  return found;
}

/** The keyed digest the probe computes for a line (`nonce`, a newline, the line; 20 hex characters). */
export function configLineDigest(nonce: string, line: string): string {
  return createHash("sha256").update(`${nonce}\n${line}`, "utf8").digest("hex").slice(0, 20);
}

/**
 * Which secret-bearing lines of the current file a whole new content changes or drops, from the probe's keyed
 * digests of those lines (the hub never holds the current secrets). A line is unchanged when the new content
 * still has a line with the same digest, wherever it moved.
 */
export function detectSecretLineChange(input: {
  nonce: string;
  before: ReadonlyArray<readonly [number, string]>;
  /** Secret-bearing lines the probe could not list (more than it reports): counted as possibly changed. */
  beforeCount?: number;
  after: string;
}): ConfigSecretChange | null {
  const pool = new Map<string, number>();
  for (const line of input.after.split("\n")) {
    const digest = configLineDigest(input.nonce, line);
    pool.set(digest, (pool.get(digest) ?? 0) + 1);
  }
  const lines: number[] = [];
  const was = new Map<string, number>();
  let modified = 0;
  for (const [line, digest] of input.before) {
    was.set(digest, (was.get(digest) ?? 0) + 1);
    const left = pool.get(digest) ?? 0;
    if (left > 0) {
      pool.set(digest, left - 1);
    } else {
      modified += 1;
      if (lines.length < 50) lines.push(line);
    }
  }
  // Lines beyond what the probe listed cannot be compared: never report them as untouched.
  const unlisted = Math.max(0, (input.beforeCount ?? input.before.length) - input.before.length);
  modified += unlisted;
  let added = 0;
  for (const entry of secretBearingLines(input.after)) {
    const digest = configLineDigest(input.nonce, entry.text);
    const left = was.get(digest) ?? 0;
    if (left > 0) was.set(digest, left - 1);
    else added += 1;
  }
  return modified > 0 || added > 0 ? { modified, lines, added } : null;
}

function patchLines(text: string): string[] {
  const masked = maskSecretsOnly(text) ?? "";
  const lines = masked.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The replacements of a patch as a diff a person can review: one hunk per edit, the text it replaces and the text
 * it writes (secrets masked), at the line the probe found it. There are no context lines: the rest of the file is
 * not read into the hub, and is not changed.
 */
export function renderConfigPatchDiff(path: string, edits: readonly ConfigPatchEdit[], at: readonly number[] = []): { diff: string; added: number; removed: number; truncated: boolean } {
  const out = [`--- a${path}`, `+++ b${path}`];
  let added = 0;
  let removed = 0;
  edits.forEach((edit, index) => {
    const oldLines = patchLines(edit.oldText);
    const newLines = edit.newText === "" ? [] : patchLines(edit.newText);
    const line = at[index];
    out.push(typeof line === "number" && line > 0
      ? `@@ -${line},${oldLines.length} +${line},${newLines.length} @@ edit ${index + 1}/${edits.length}`
      : `@@ edit ${index + 1}/${edits.length} @@`);
    for (const entry of oldLines) out.push(`-${entry}`);
    for (const entry of newLines) out.push(`+${entry}`);
    removed += oldLines.length;
    added += newLines.length;
  });
  const text = `${out.join("\n")}\n`;
  const truncated = text.length > CONFIG_PREVIEW_MAX_DIFF_CHARS;
  return { diff: truncated ? `${text.slice(0, CONFIG_PREVIEW_MAX_DIFF_CHARS)}\n` : text, added, removed, truncated };
}

function decodeUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Classify the path (refusal tier first), normalize the content, and take the read-only preview of the current
 * file unless it is protected. Throws a BusinessError the model can act on when the change cannot be made.
 */
export async function prepareConfigChange(input: {
  args: Record<string, unknown>;
  server: DirectChannelServer;
  teamId: string | null;
  access: Record<string, unknown>;
  signal?: AbortSignal;
  revalidate?: () => Promise<void>;
  locale?: Locale;
}): Promise<PreparedConfigChange> {
  const locale = input.locale ?? "zh";
  const classification = classifyConfigWritePath(input.args.configPath);
  if (!classification.allowed) {
    throw new HostedNonDisclosingError(t("backend.ai.configPathRefused", locale, {
      path: typeof input.args.configPath === "string" ? input.args.configPath.slice(0, 300) : "",
      reason: t(`backend.ai.configPathRefused.${classification.reason}`, locale),
    }));
  }
  const path = classification.path;
  const changeId = newConfigChangeId();
  // What the probe learns comes from the machine itself (a symlinked directory, a hard-linked or foreign-owned file,
  // a transport failure naming the host, how long the file is, whether a text occurs in it): it is bound to this
  // server and needs a read AND connect grant wherever it is shown again, as the probe's own output would.
  const probedServer = [{ id: input.server.id, teamId: input.server.teamId ?? null }];
  const nonce = randomBytes(12).toString("hex");

  // ── What is to be written: a whole content, or targeted replacements applied on the server ──
  let edits: ConfigPatchEdit[] | null = null;
  let content = "";
  if (input.args.edits !== undefined) {
    if (input.args.content !== undefined) throw new HostedNonDisclosingError(t("apiAiChat.configPatchRefused.shape", locale));
    const patch = normalizeConfigPatchEdits(input.args.edits);
    if (!("edits" in patch)) throw new HostedNonDisclosingError(t(`apiAiChat.configPatchRefused.${patch.refusal}`, locale));
    edits = patch.edits;
  } else {
    // A placeholder echoed from a masked read would overwrite the real secret with the literal placeholder.
    if (containsRedactionPlaceholder(input.args.content)) {
      throw new HostedNonDisclosingError(t("apiAiChat.configContentPlaceholder", locale));
    }
    const normalized = normalizeConfigContentForWrite(input.args.content);
    if (normalized === null) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters", locale));
    content = normalized;
  }
  const afterSha256 = edits ? "" : sha256Hex(content);
  const base = {
    v: 1 as const, path, protected: classification.protected, afterSha256, truncated: false, added: 0, removed: 0,
    ...(edits ? { mode: "patch" as const } : {}),
  };
  const patchDiff = (at?: readonly number[]) => renderConfigPatchDiff(path, edits ?? [], at);
  const patchFields = (answerPatch?: ProbePatchAnswer & { ok: true }) => edits
    ? { edits, ...(answerPatch ? { patchAfterSha256: answerPatch.afterSha256 } : {}) }
    : {};

  if (classification.protected) {
    // Never read a credential-shaped file for a preview: no content, no diff, no digest. A patch still shows the
    // replacements it carries (they are the proposal itself, not the file).
    const shown = edits ? patchDiff() : null;
    return {
      path, protected: true, changeId, expectedBeforeSha256: "*", ...patchFields(),
      preview: {
        ...base, status: "protected", beforeSha256: null, diff: shown?.diff ?? null, notice: "protected_not_read",
        ...(shown ? { added: shown.added, removed: shown.removed, truncated: shown.truncated } : {}),
      },
    };
  }

  const probe = buildConfigProbeCommand(path, { nonce, ...(edits ? { edits } : {}) });
  let answer: ProbeAnswer | null = null;
  if (probe) {
    try {
      const run = await runDirectServerCommand({
        server: input.server, command: probe, teamId: input.teamId, access: input.access,
        timeoutMs: 30_000, signal: input.signal, revalidate: input.revalidate, locale,
        scrubOutputAfterRead: true,
      });
      answer = run.ok ? parseConfigProbeOutput(run.result.stdout) : null;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof HostedServerDisclosureError) throw error;
      if (error instanceof BusinessError) throw new HostedServerDisclosureError(error.message, probedServer, "connect");
      answer = null;
    }
  }

  if (answer && !answer.ok && BLOCKING_PROBE_ERRORS.has(answer.error)) {
    throw new HostedServerDisclosureError(
      t(`backend.ai.configPreviewRefused.${answer.error}`, locale, { path }),
      probedServer,
      "connect",
    );
  }
  const unavailable = (): PreparedConfigChange => {
    const shown = edits ? patchDiff() : null;
    return {
      path, protected: false, changeId, expectedBeforeSha256: "*", ...patchFields(),
      preview: {
        ...base, status: "unavailable", beforeSha256: null, diff: shown?.diff ?? null, notice: "probe_failed",
        ...(shown ? { added: shown.added, removed: shown.removed, truncated: shown.truncated } : {}),
      },
    };
  };
  if (!answer || !answer.ok) return unavailable();
  if (!answer.exists) {
    // A patch changes a file that is there; a new file is written whole.
    if (edits) throw new HostedServerDisclosureError(t("apiAiChat.configPatchTargetMissing", locale, { path }), probedServer, "connect");
    const diff = createUnifiedDiff("", content, { path, maxBytes: CONFIG_PREVIEW_MAX_DIFF_CHARS });
    return {
      path, protected: false, changeId, expectedBeforeSha256: "absent",
      preview: {
        ...base, status: "new_file", beforeSha256: null,
        diff: maskCommandOutput(diff.diff, CONFIG_PREVIEW_MAX_DIFF_CHARS), truncated: diff.truncated,
        added: diff.added, removed: diff.removed, notice: null,
      },
    };
  }
  if (answer.binary === true) {
    if (edits) throw new HostedServerDisclosureError(t("apiAiChat.configPatchBinary", locale, { path }), probedServer, "connect");
    return {
      path, protected: false, changeId, expectedBeforeSha256: answer.sha256,
      preview: { ...base, status: "binary", beforeSha256: answer.sha256, diff: null, notice: "binary" },
    };
  }

  if (edits) {
    const patch = answer.patch;
    // An older or cut-off probe answer says nothing about the patch: the card still shows the replacements, and
    // the write (which applies them under the same exactly-once rule) needs an explicit confirmation.
    if (!patch) return unavailable();
    if (!patch.ok) {
      throw new HostedServerDisclosureError(
        t(patch.error === "ambiguous" ? "apiAiChat.configPatchAmbiguous" : "apiAiChat.configPatchNoMatch", locale, {
          index: patch.index + 1, count: patch.count, path,
        }),
        probedServer,
        "connect",
      );
    }
    const shown = patchDiff(patch.at);
    const secretChange: ConfigSecretChange | null = patch.secretModifiedCount > 0 || patch.secretAdded > 0
      ? { modified: patch.secretModifiedCount, lines: patch.secretModified.slice(0, 50), added: patch.secretAdded }
      : null;
    const lineCounts = typeof answer.lines === "number" ? { beforeLines: answer.lines, afterLines: patch.afterLines } : {};
    if (patch.afterSha256 === answer.sha256) {
      return {
        path, protected: false, changeId, expectedBeforeSha256: answer.sha256, ...patchFields(patch),
        preview: { ...base, afterSha256: patch.afterSha256, status: "unchanged", beforeSha256: answer.sha256, diff: "", notice: null, ...lineCounts },
      };
    }
    return {
      path, protected: false, changeId, expectedBeforeSha256: answer.sha256, ...patchFields(patch),
      preview: {
        ...base, afterSha256: patch.afterSha256, status: "diff", beforeSha256: answer.sha256,
        diff: shown.diff, truncated: shown.truncated, added: shown.added, removed: shown.removed, notice: null,
        ...lineCounts,
        ...(secretChange ? { secretChange } : {}),
      },
    };
  }

  const bytes = Buffer.from(answer.content, "base64");
  const beforeSha256 = answer.masked
    ? answer.sha256
    : sha256Hex(bytes) === answer.sha256
      ? answer.sha256
      : null;
  if (!beforeSha256) return unavailable();
  if (beforeSha256 === afterSha256) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "unchanged", beforeSha256, diff: "", notice: null },
    };
  }
  const before = decodeUtf8(bytes);
  // A whole-file write from a partial read (the model saw one page of the file) silently drops the rest: a new
  // content that loses most of a non-trivial file's lines is held back until the model says it is meant.
  const afterLines = countTextLines(content);
  const beforeLines = typeof answer.lines === "number" ? answer.lines : before === null ? null : countTextLines(before);
  if (
    beforeLines !== null && beforeLines >= CONFIG_TRUNCATION_MIN_LINES &&
    afterLines < beforeLines * CONFIG_TRUNCATION_MIN_SHARE && input.args.allowTruncation !== true
  ) {
    throw new HostedServerDisclosureError(
      t("apiAiChat.configTruncationGuard", locale, { path, before: beforeLines, after: afterLines }),
      probedServer,
      "connect",
    );
  }
  const lineCounts = beforeLines === null ? {} : { beforeLines, afterLines };
  // The masked diff cannot show a changed secret (both sides read `[REDACTED]`): say it beside the diff.
  const secretChange = answer.secret
    ? detectSecretLineChange({ nonce, before: answer.secret, beforeCount: answer.secretCount, after: content })
    : null;
  const secretFields = secretChange ? { secretChange } : {};
  const diffAfter = answer.masked ? (maskSecretsOnly(content) ?? content) : content;
  const diff = before === null ? null : createUnifiedDiff(before, diffAfter, { path, maxBytes: CONFIG_PREVIEW_MAX_DIFF_CHARS });
  if (!diff || diff.binary) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "binary", beforeSha256, diff: null, notice: "binary", ...secretFields },
    };
  }
  if (diff.newlineOnly) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "diff", beforeSha256, diff: "", truncated: false, added: 0, removed: 0, notice: "newline_only", ...lineCounts, ...secretFields },
    };
  }
  return {
    path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
    preview: {
      ...base, status: "diff", beforeSha256,
      diff: maskCommandOutput(diff.diff, CONFIG_PREVIEW_MAX_DIFF_CHARS), truncated: diff.truncated,
      added: diff.added, removed: diff.removed, notice: null, ...lineCounts, ...secretFields,
    },
  };
}

/** Frozen shape on a `modify_config` action result (read by the audit evidence chain). */
export type ConfigChangeResultV1 = {
  v: 1;
  path: string;
  protected: boolean;
  beforeSha256: string | null;
  afterSha256: string | null;
  backupId: string | null;
  status: string;
};

/** Frozen shape on a `rollback_config` action result (read by the audit evidence chain). */
export type ConfigRollbackResultV1 = {
  v: 1;
  sourceActionId: string;
  backupId: string;
  restoredSha256: string | null;
  actionId: string;
  requestedAt: string;
};

export function configChangeFromTrailer(
  params: Record<string, unknown>,
  trailer: ConfigResultTrailer | null,
  commandStatus: string,
): ConfigChangeResultV1 {
  const classification = classifyConfigWritePath(params.configPath);
  const path = classification.path ?? (typeof params.configPath === "string" ? params.configPath : "") ?? trailer?.path ?? "";
  const preview = params.configPreview && typeof params.configPreview === "object"
    ? (params.configPreview as Record<string, unknown>)
    : {};
  const applied = Boolean(trailer?.ok && trailer.op === "write");
  return {
    v: 1,
    path,
    protected: trailer?.protected === true || (classification.allowed && classification.protected),
    beforeSha256: applied ? trailer!.beforeSha256 : hexOrNull(preview.beforeSha256),
    afterSha256: applied ? trailer!.afterSha256 : hexOrNull(preview.afterSha256),
    backupId: applied ? trailer!.backupId : null,
    status: applied ? (trailer!.status ?? "applied") : trailer?.error ? `failed:${trailer.error}` : commandStatus.toLowerCase(),
  };
}

export function configRollbackFromTrailer(
  actionId: string,
  params: Record<string, unknown>,
  trailer: ConfigResultTrailer | null,
  requestedAt: Date,
): ConfigRollbackResultV1 {
  return {
    v: 1,
    sourceActionId: typeof params.rollbackOf === "string" ? params.rollbackOf : "",
    backupId: typeof params.backupId === "string" ? params.backupId : "",
    restoredSha256: trailer?.ok && trailer.op === "restore" ? trailer.restoredSha256 : null,
    actionId,
    requestedAt: requestedAt.toISOString(),
  };
}
