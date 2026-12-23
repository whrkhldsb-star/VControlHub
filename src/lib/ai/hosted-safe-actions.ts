import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { maskSecretsOnly, truncateHeadTail } from "@/lib/command/output-masker";
import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { deserializeDialect, sudoFor } from "@/lib/ssh/os-dialect";
import { buildCommand, parseReadFileOutput } from "./hosted-command-builder";
import {
  isHostedActionType,
  permissionDeniedMessage,
  requiredPermissionForAction,
  SERVERLESS_ACTION_TYPES,
  sessionForTeamScope,
  windowsSupportsAction,
  windowsToolUnsupportedMessage,
  type HostedActionExecutionContext,
} from "./hosted-helpers";
import { executeServerlessQuery } from "./hosted-safe-queries";
import { executeServiceRead, SERVICE_READ_ACTION_TYPES } from "./hosted-service-reads";
import { runDirectServerCommand } from "@/lib/command/direct-channel";
import { watchedServicesOf } from "@/lib/server-services";

// ── 执行安全操作（Agent 优先，SSH 回退） ───────────────────

/** Characters of a read tool's output the model and the transcript keep (start and end around a marker). */
const SAFE_ACTION_STDOUT_CHARS = 5_000;
const SAFE_ACTION_STDERR_CHARS = 2_000;
/** Characters of one `read_file` page (the remote program already stops at whole lines within a byte budget). */
const READ_FILE_MAX_CHARS = 16_000;

/**
 * What `read_file` answers: the page of the file, and exactly which part of it that is. `truncated` is true
 * whenever the content is not the whole file, so a model never mistakes a page for the file.
 */
export function readFileToolData(stdout: string | null | undefined): Record<string, unknown> {
  const { meta, content: raw } = parseReadFileOutput(stdout);
  if (meta?.binary === true) {
    return { content: "", binary: true, truncated: false, totalLines: null, returnedRange: null, sizeBytes: typeof meta.sizeBytes === "number" ? meta.sizeBytes : null };
  }
  const masked = maskSecretsOnly(raw) ?? "";
  const content = truncateHeadTail(masked, READ_FILE_MAX_CHARS);
  const contentCut = content !== masked;
  if (!meta) {
    // An answer without its header (it should not happen): say plainly that the extent is unknown.
    return { content, truncated: true, totalLines: null, returnedRange: null, extentUnknown: true };
  }
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const startLine = number(meta.startLine);
  const endLine = number(meta.endLine);
  const moreAfter = meta.moreAfter === true;
  return {
    content,
    totalLines: number(meta.totalLines),
    returnedRange: startLine !== null && endLine !== null ? { startLine, endLine } : null,
    returnedLines: number(meta.returnedLines) ?? 0,
    truncated: meta.truncated === true || contentCut,
    ...(moreAfter && endLine !== null ? { nextStartLine: endLine + 1 } : {}),
    ...(meta.moreBefore === true ? { moreBefore: true } : {}),
    ...(meta.lineCut === true || contentCut ? { contentCut: true } : {}),
    sizeBytes: number(meta.sizeBytes),
  };
}

export async function executeSafeAction(
  action: {
    actionType: string;
    serverId: string | null;
    teamId: string | null;
    params: Record<string, unknown>;
  },
  context?: HostedActionExecutionContext,
): Promise<{ success: boolean; data: unknown; error?: string }> {
  const locale = context?.locale ?? "zh";
  if (context && !sessionHasPermission(context.session, context.requiredPermission ?? requiredPermissionForAction(action.actionType))) {
    return { success: false, data: null, error: permissionDeniedMessage(action.actionType, context.locale) };
  }

  context?.signal?.throwIfAborted();
  if (SERVERLESS_ACTION_TYPES.has(action.actionType)) {
    await context?.revalidate?.();
    context?.signal?.throwIfAborted();
  }
  const serverlessResult = await executeServerlessQuery(
    { actionType: action.actionType, params: action.params },
    sessionForTeamScope(context?.session),
    context?.locale,
    context?.knowledgeBudget,
  );
  if (serverlessResult) return serverlessResult;

  if (action.actionType === "run_playbook") {
    // Dangerous: never auto-execute. Confirm path queues a Playbook run after user approval.
    return {
      success: false,
      data: null,
      error: t( "backend.ai.runPlaybookRequiresConfirmation", locale),
    };
  }

  if (!action.serverId || action.teamId === undefined) {
    return { success: false, data: null, error: t( "backend.ai.noServerSpecified", locale), };
  }

  // Team-scoped server load (IDOR: never SSH into out-of-team hosts).
  const scope = sessionForTeamScope(context?.session);
  const access = scope ? serverTeamWhere(scope, "connect") : { teamId: null };
  const server = await prisma.server.findFirst({
    where: { id: action.serverId, enabled: true, teamId: action.teamId, AND: [access] },
    include: { sshKey: true },
  });

  if (!server) {
    return { success: false, data: null, error: t( "backend.ai.serverNotFound", locale), };
  }

  try {
    if (!isHostedActionType(action.actionType)) {
      return { success: false, data: null, error: t("backend.ai.unsupportedActionType", locale) };
    }
    // Windows (Agent-only): refuse Linux-only tools before building or dispatching anything.
    if (server.operatingSystem === "WINDOWS" && !windowsSupportsAction(action.actionType)) {
      return { success: false, data: null, error: windowsToolUnsupportedMessage(action.actionType, locale) };
    }
    // The services page's own reads, with its access: no command text of their own.
    if (SERVICE_READ_ACTION_TYPES.has(action.actionType)) {
      if (!scope) return { success: false, data: null, error: t("backend.ai.serverNotFound", locale) };
      return await executeServiceRead(action.actionType, server.id, action.params, scope, locale);
    }
    const dialect = server.osDialect ? deserializeDialect(server.osDialect) : undefined;
    const command = buildCommand(action.actionType, action.params, dialect, server.operatingSystem, sudoFor(server));
    if (!command) {
      const error = server.operatingSystem === "WINDOWS"
        ? windowsToolUnsupportedMessage(action.actionType, locale)
        : t("backend.ai.unsupportedActionType", locale);
      return { success: false, data: null, error };
    }

    // Agent first; Linux may fall back to SSH, Windows never does (hard stop in the transport).
    const run = await runDirectServerCommand({
      server, command, teamId: action.teamId, access,
      timeoutMs: 60_000, signal: context?.signal, revalidate: context?.revalidate, locale,
    });
    if (!run.ok) return { success: false, data: null, error: run.error };
    const { result, transport } = run;
    const code = result.exitCode ?? 255;
    // Redact before cutting: the key that identifies a secret may otherwise be just outside the excerpt saved and
    // sent to the model. A long output keeps its start and its end around an explicit marker (never a silent tail).
    const stderr = truncateHeadTail(maskSecretsOnly(result.stderr) ?? "", SAFE_ACTION_STDERR_CHARS);
    if (action.actionType === "read_file" && code === 0) {
      return { success: true, data: { ...readFileToolData(result.stdout), stderr, exitCode: code, transport } };
    }
    // What the platform last saw of the services marked "tell me when it stops", beside the summary.
    const watched = action.actionType === "get_status" ? { watchedServices: await watchedServicesOf(server.id) } : {};
    return {
      success: code === 0,
      data: {
        stdout: truncateHeadTail(maskSecretsOnly(result.stdout) ?? "", SAFE_ACTION_STDOUT_CHARS),
        stderr,
        exitCode: code,
        transport,
        ...watched,
      },
      error: code !== 0
        ? t("backend.ai.commandExecutionFailed", locale, { code })
        : undefined,
    };
  } catch (err) {
    context?.signal?.throwIfAborted();
    if (err instanceof ForbiddenError) throw err;
    return {
      success: false,
      data: null,
      error: t("backend.ai.executionFailed", locale, {
        error: err instanceof Error
          ? err.message
          : t("backend.ai.unknownError", locale),
      }),
    };
  }
}
