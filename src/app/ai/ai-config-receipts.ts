import type { ConfigChangeReceipt, ConfigPreview } from "./ai-types";

const SHA256_HEX = /^[0-9a-f]{64}$/;

function hexOrNull(value: unknown): string | null {
  return typeof value === "string" && SHA256_HEX.test(value) ? value : null;
}

/** The page-only diff preview a `modify_config` card carries in its params (null on older cards). */
export function configPreviewOf(params: Record<string, unknown>): ConfigPreview | null {
  const raw = params.configPreview;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const preview = raw as Record<string, unknown>;
  const statuses = ["diff", "new_file", "unchanged", "protected", "binary", "unavailable"] as const;
  const status = statuses.find((entry) => entry === preview.status);
  if (!status || typeof preview.path !== "string") return null;
  return {
    v: 1,
    status,
    path: preview.path,
    protected: preview.protected === true,
    beforeSha256: hexOrNull(preview.beforeSha256),
    afterSha256: hexOrNull(preview.afterSha256) ?? "",
    diff: typeof preview.diff === "string" ? preview.diff : null,
    truncated: preview.truncated === true,
    added: typeof preview.added === "number" ? preview.added : 0,
    removed: typeof preview.removed === "number" ? preview.removed : 0,
    notice: typeof preview.notice === "string" ? preview.notice : null,
    ...(preview.mode === "patch" ? { mode: "patch" as const } : {}),
    ...(secretChangeOf(preview.secretChange) ? { secretChange: secretChangeOf(preview.secretChange) } : {}),
    ...(typeof preview.beforeLines === "number" ? { beforeLines: preview.beforeLines } : {}),
    ...(typeof preview.afterLines === "number" ? { afterLines: preview.afterLines } : {}),
  };
}

/** The secret-bearing lines a config change touches, when the preview recorded any. */
function secretChangeOf(raw: unknown): { modified: number; lines: number[]; added: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const modified = typeof record.modified === "number" && record.modified > 0 ? record.modified : 0;
  const added = typeof record.added === "number" && record.added > 0 ? record.added : 0;
  if (modified === 0 && added === 0) return null;
  const lines = Array.isArray(record.lines) ? record.lines.filter((line): line is number => typeof line === "number") : [];
  return { modified, lines, added };
}

/** The replacements of a `patch_config` card (`params.edits`), as text. */
export function configPatchEditsOf(params: Record<string, unknown>): Array<{ oldText: string; newText: string }> {
  if (!Array.isArray(params.edits)) return [];
  return params.edits.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { oldText, newText } = entry as Record<string, unknown>;
    return typeof oldText === "string" && typeof newText === "string" ? [{ oldText, newText }] : [];
  });
}

/** The `configChange` receipt of a completed `modify_config` (null when it kept none). */
export function configChangeOf(result: string | null | undefined): ConfigChangeReceipt | null {
  if (!result) return null;
  try {
    const parsed: unknown = JSON.parse(result);
    const change = parsed && typeof parsed === "object" ? (parsed as { configChange?: unknown }).configChange : null;
    if (!change || typeof change !== "object" || Array.isArray(change)) return null;
    const record = change as Record<string, unknown>;
    if (typeof record.path !== "string") return null;
    return {
      v: 1,
      path: record.path,
      protected: record.protected === true,
      beforeSha256: hexOrNull(record.beforeSha256),
      afterSha256: hexOrNull(record.afterSha256),
      backupId: typeof record.backupId === "string" && record.backupId ? record.backupId : null,
      status: typeof record.status === "string" ? record.status : null,
    };
  } catch {
    return null;
  }
}

/** A completed config change whose backup a one-click rollback can restore. */
export function canRollbackConfig(action: { actionType?: string; status?: string | null; result?: string | null }): boolean {
  if (action.actionType !== "modify_config" || action.status !== "COMPLETED") return false;
  const change = configChangeOf(action.result);
  return Boolean(change?.backupId && change.status === "applied");
}
