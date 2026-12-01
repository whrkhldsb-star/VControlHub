/**
 * `modify_config` preview & result parsing (R20 Item 5).
 *
 * The preview is a read-only guarded probe over the direct Agent / SSH channel (never a CommandRequest): the
 * file is opened O_NOFOLLOW|O_NONBLOCK, must be a regular file of at most 512 KiB, and its digest becomes the
 * compare-and-swap value of the write. The unified diff is masked and stored on the action for the page only.
 *
 * SECURITY INVARIANT: the preview (the current file content and the diff) never enters the model's context. It
 * lives in `AiHostedAction.params.configPreview`, which is sent to the page (cards, live status) and never to
 * the provider; the tool messages the model reads carry only the pending/outcome summary.
 */
import { createHash, randomUUID } from "node:crypto";

import { maskCommandOutput, maskSecretsOnly } from "@/lib/command/output-masker";
import { BusinessError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { createUnifiedDiff } from "@/lib/text/unified-diff";

import { classifyConfigWritePath, SHA256_HEX_REGEX } from "./config-write-policy";
import {
  buildConfigProbeCommand,
  CONFIG_PROBE_MARKER,
  CONFIG_RESULT_MARKER,
  normalizeConfigContentForWrite,
} from "./hosted-command-builder";
import { HostedNonDisclosingError, HostedServerDisclosureError } from "./hosted-helpers";
import { runHostedServerCommand, type HostedTransportServer } from "./hosted-transport";

export const CONFIG_PREVIEW_MAX_DIFF_CHARS = 24_000;

export type ConfigPreviewStatus = "diff" | "new_file" | "unchanged" | "protected" | "binary" | "unavailable";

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
};

export type PreparedConfigChange = {
  path: string;
  protected: boolean;
  /** Server-generated: names the backup directory and the temp file. */
  changeId: string;
  /** Compare-and-swap value of the write: a digest, `absent`, or `*`. */
  expectedBeforeSha256: string;
  preview: ConfigPreviewV1;
};

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function newConfigChangeId(): string {
  return `cfg_${randomUUID().replace(/-/g, "")}`;
}

type ProbeAnswer =
  | { ok: true; exists: false }
  | { ok: true; exists: true; sha256: string; binary: true; size: number }
  | { ok: true; exists: true; sha256: string; binary?: false; content: string; masked?: boolean; size: number }
  | { ok: false; error: string };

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
      return {
        ok: true,
        exists: true,
        sha256: answer.sha256,
        content: answer.content,
        ...(answer.masked === true ? { masked: true } : {}),
        size,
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
  server: HostedTransportServer;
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
  const content = normalizeConfigContentForWrite(input.args.content);
  if (content === null) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters", locale));
  const path = classification.path;
  const afterSha256 = sha256Hex(content);
  const changeId = newConfigChangeId();
  const base = { v: 1 as const, path, protected: classification.protected, afterSha256, truncated: false, added: 0, removed: 0 };

  if (classification.protected) {
    // Never read a credential-shaped file for a preview: no content, no diff, no digest.
    return {
      path, protected: true, changeId, expectedBeforeSha256: "*",
      preview: { ...base, status: "protected", beforeSha256: null, diff: null, notice: "protected_not_read" },
    };
  }

  const probe = buildConfigProbeCommand(path);
  let answer: ProbeAnswer | null = null;
  // What the probe learns comes from the machine itself (a symlinked directory, a hard-linked or foreign-owned file,
  // a transport failure naming the host): it is bound to this server and needs a read AND connect grant wherever it
  // is shown again, as the probe's own output would.
  const probedServer = [{ id: input.server.id, teamId: input.server.teamId ?? null }];
  if (probe) {
    try {
      const run = await runHostedServerCommand({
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
  if (!answer || !answer.ok) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: "*",
      preview: { ...base, status: "unavailable", beforeSha256: null, diff: null, notice: "probe_failed" },
    };
  }
  if (!answer.exists) {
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
    return {
      path, protected: false, changeId, expectedBeforeSha256: answer.sha256,
      preview: { ...base, status: "binary", beforeSha256: answer.sha256, diff: null, notice: "binary" },
    };
  }
  const bytes = Buffer.from(answer.content, "base64");
  const beforeSha256 = answer.masked
    ? answer.sha256
    : sha256Hex(bytes) === answer.sha256
      ? answer.sha256
      : null;
  if (!beforeSha256) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: "*",
      preview: { ...base, status: "unavailable", beforeSha256: null, diff: null, notice: "probe_failed" },
    };
  }
  if (beforeSha256 === afterSha256) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "unchanged", beforeSha256, diff: "", notice: null },
    };
  }
  const before = decodeUtf8(bytes);
  const diffAfter = answer.masked ? (maskSecretsOnly(content) ?? content) : content;
  const diff = before === null ? null : createUnifiedDiff(before, diffAfter, { path, maxBytes: CONFIG_PREVIEW_MAX_DIFF_CHARS });
  if (!diff || diff.binary) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "binary", beforeSha256, diff: null, notice: "binary" },
    };
  }
  if (diff.newlineOnly) {
    return {
      path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
      preview: { ...base, status: "diff", beforeSha256, diff: "", truncated: false, added: 0, removed: 0, notice: "newline_only" },
    };
  }
  return {
    path, protected: false, changeId, expectedBeforeSha256: beforeSha256,
    preview: {
      ...base, status: "diff", beforeSha256,
      diff: maskCommandOutput(diff.diff, CONFIG_PREVIEW_MAX_DIFF_CHARS), truncated: diff.truncated,
      added: diff.added, removed: diff.removed, notice: null,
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
