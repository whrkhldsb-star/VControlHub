import { classifyConfigWritePath } from "@/lib/command";
import { SHA256_HEX_REGEX } from "./config-write-policy";
import { CONFIG_PROBE_MARKER, CONFIG_RESULT_MARKER } from "./hosted-command-builder";

/** What the probe found when it applied a patch to the real file, on the server (never the content). */
export type ProbePatchAnswer =
  | { ok: true; afterSha256: string; afterLines: number; at: number[]; secretModified: number[]; secretModifiedCount: number; secretAdded: number }
  | { ok: false; index: number; error: "no_match" | "ambiguous"; count: number };

export type ProbeAnswer =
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
