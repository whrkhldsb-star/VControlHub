import { classifyConfigWritePath, isProtectedConfigAction } from "@/lib/ai/config-write-policy";
import { prisma } from "@/lib/db";
import { maskCommandOutput } from "./output-masker";
import { hostedActionIdFromKey } from "./reviewed-content";

export type CommandConfigReviewPreview = {
  actionType: "modify_config" | "rollback_config";
  path: string;
  protected: boolean;
  status: string;
  diff: string | null;
  truncated: boolean;
  added: number;
  removed: number;
  notice: string | null;
  backupId: string | null;
  force: boolean;
};

export function parseHostedActionParams(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function buildConfigReviewPreview(
  action: { actionType: string; params: string; serverId: string | null },
  allowDiff: boolean,
): CommandConfigReviewPreview | null {
  if (action.actionType !== "modify_config" && action.actionType !== "rollback_config") return null;
  const params = parseHostedActionParams(action.params);
  const classification = classifyConfigWritePath(params.configPath);
  const path = classification.path ?? (typeof params.configPath === "string" ? params.configPath : "");
  if (!path) return null;
  const isProtected = isProtectedConfigAction(action.actionType, params);
  const rawPreview =
    params.configPreview && typeof params.configPreview === "object" && !Array.isArray(params.configPreview)
      ? (params.configPreview as Record<string, unknown>)
      : null;
  const rawDiff = allowDiff && !isProtected && typeof rawPreview?.diff === "string" ? rawPreview.diff : null;
  return {
    actionType: action.actionType,
    path,
    protected: isProtected,
    status:
      typeof rawPreview?.status === "string"
        ? rawPreview.status
        : isProtected
          ? "protected"
          : action.actionType === "rollback_config"
            ? "rollback"
            : "unavailable",
    diff: rawDiff ? maskCommandOutput(rawDiff, 24_000) : null,
    truncated: rawPreview?.truncated === true,
    added: typeof rawPreview?.added === "number" ? rawPreview.added : 0,
    removed: typeof rawPreview?.removed === "number" ? rawPreview.removed : 0,
    notice: typeof rawPreview?.notice === "string" ? rawPreview.notice : isProtected ? "protected_not_read" : null,
    backupId: typeof params.backupId === "string" ? params.backupId : null,
    force: params.force === true,
  };
}

export async function loadConfigReviewActionsByRequestId(
  requests: ReadonlyArray<{ id: string; teamId: string | null; idempotencyKey?: string | null }>,
): Promise<Map<string, { actionType: string; params: string; serverId: string | null; teamId: string | null }>> {
  const result = new Map<string, { actionType: string; params: string; serverId: string | null; teamId: string | null }>();
  if (requests.length === 0 || typeof prisma.aiHostedAction?.findMany !== "function") return result;
  const candidateRequests = requests.filter((req) => Boolean(hostedActionIdFromKey(req.idempotencyKey)));
  if (candidateRequests.length === 0) return result;
  const requestIds = candidateRequests.map((req) => req.id);
  const actionIds = candidateRequests
    .map((req) => hostedActionIdFromKey(req.idempotencyKey))
    .filter((id): id is string => Boolean(id));
  const actions = await prisma.aiHostedAction.findMany({
    where: {
      actionType: { in: ["modify_config", "rollback_config"] },
      OR: [
        { commandRequestId: { in: requestIds } },
        ...(actionIds.length > 0 ? [{ id: { in: actionIds } }] : []),
      ],
    },
    select: { id: true, commandRequestId: true, actionType: true, params: true, serverId: true, teamId: true },
  });
  if (!Array.isArray(actions)) return result;
  const byCommandId = new Map<string, (typeof actions)[number]>();
  const byActionId = new Map<string, (typeof actions)[number]>();
  for (const action of actions) {
    if (action.commandRequestId) byCommandId.set(action.commandRequestId, action);
    byActionId.set(action.id, action);
  }
  for (const req of candidateRequests) {
    const keyId = hostedActionIdFromKey(req.idempotencyKey);
    const matched = byCommandId.get(req.id) ?? (keyId ? byActionId.get(keyId) : undefined);
    if (matched && matched.teamId === req.teamId) {
      result.set(req.id, matched);
    }
  }
  return result;
}
