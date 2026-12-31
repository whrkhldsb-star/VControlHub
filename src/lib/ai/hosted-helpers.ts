/** Permission mapping and server / playbook resolution of the assistant's hosted actions. */

import type { AiAutomationMode } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { KnowledgeBudget } from "./knowledge";
import type { Permission } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, isGlobalTeamManager, seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { BusinessError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { diagnosisRead } from "@/lib/operations/access";
import { deserializeDialect, sudoFor } from "@/lib/ssh/os-dialect";
import { clampRolloutConcurrency, commandRequestTitle, COMMAND_REASON_MAX_LENGTH } from "@/lib/command/schema";

import { HOSTED_ENDPOINT_SELECT, hostedEndpointFingerprint } from "@/lib/command";
import {
  DEFAULT_AI_ROLLOUT_CONCURRENCY,
  getOpenAIToolsFormat,
  getToolByActionType,
  HOSTED_TOOLS,
  MAX_AI_COMMAND_TARGETS,
  type HostedActionType,
  type HostedTool,
} from "./hosted-tools";

export type HostedActionSession = Pick<SessionPayload, "userId" | "roles"> &
  Partial<Pick<SessionPayload, "permissions" | "currentTeamId">>;

export type HostedActionExecutionContext = {
  session: HostedActionSession;
  signal?: AbortSignal;
  knowledgeBudget?: KnowledgeBudget;
  revalidate?: () => Promise<void>;
  locale?: Locale;
};

export type DisclosedServerRef = {
  id: string;
  teamId: string | null;
};

const NON_DISCLOSING_ERROR = Symbol("hostedNonDisclosingError");

/**
 * Business error whose message contains only fixed copy, tool names, constants,
 * or model-supplied arguments — never server inventory or remote output.
 */
export class HostedNonDisclosingError extends BusinessError {
  readonly [NON_DISCLOSING_ERROR] = true;

  constructor(message: string) {
    super(message);
  }
}

/** Tag an existing Error (such as NotFoundError, ValidationError, or ForbiddenError) as non-disclosing. */
export function markNonDisclosingError<T extends Error>(error: T): T {
  (error as T & { [NON_DISCLOSING_ERROR]?: true })[NON_DISCLOSING_ERROR] = true;
  return error;
}

export function isNonDisclosingHostedError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { [NON_DISCLOSING_ERROR]?: unknown })[NON_DISCLOSING_ERROR] === true,
  );
}

/**
 * Business error whose message names specific servers (for example an ambiguous
 * name match or a Windows node without an Agent), carrying their identities so
 * live streaming and conversation history can enforce current server visibility.
 *
 * `capability` is the grant the disclosure needs: an inventory fact (a name, an
 * address, the operating system or management mode the server list shows) needs
 * read; a fact learned from the machine itself (a config probe's answer, a
 * transport error) needs read AND connect, as the probe's own output would.
 */
export class HostedServerDisclosureError extends BusinessError {
  readonly disclosedServers: DisclosedServerRef[];
  readonly capability: "read" | "connect";

  constructor(message: string, disclosedServers: DisclosedServerRef[], capability: "read" | "connect" = "read") {
    super(message);
    this.disclosedServers = disclosedServers;
    this.capability = capability;
  }
}

export function sessionForTeamScope(
  session?: HostedActionSession | null,
): TeamSession | null {
  if (!session) return null;
  return { ...session, currentTeamId: session.currentTeamId ?? null };
}

/**
 * Whether an action row with `teamId === null` may validly reference servers
 * belonging to any live customer team (all-customers admin read queries and
 * legacy team-less playbooks).
 */
export function allowsAnyLiveTeamForAction(
  session: HostedActionSession | TeamSession,
  actionType: string,
  teamId: string | null,
): boolean {
  if (teamId !== null) return false;
  const scope = sessionForTeamScope(session);
  if (!scope || !seesAllCustomers(scope)) return false;
  return getToolByActionType(actionType)?.anyCustomer === true;
}

/** What its tool definition names; an action no tool has needs the most privileged permission (fail closed). */
function actionPermissions(actionType: string): readonly Permission[] {
  return getToolByActionType(actionType)?.permissions ?? ["server:ssh"];
}

export function requiredPermissionForAction(actionType: string): Permission {
  return actionPermissions(actionType)[0]!;
}

export function missingHostedPermission(session: HostedActionSession, actionType: string): Permission | undefined {
  return actionPermissions(actionType).find((permission) => !sessionHasPermission(session, permission));
}

/** Inventory, task and command readers can use the same assistant without an SSH grant. */
export function canUseHostedOperations(session: HostedActionSession) {
  return HOSTED_TOOLS.some((tool) =>
    tool.kind !== "page_only" && tool.actionType !== "search_knowledge" && !missingHostedPermission(session, tool.actionType));
}

/** A listing may include other team members' tasks or output visible only to an approver. */
export function activityReadScope(actionType: string, viewer: HostedActionSession) {
  let grants: Permission[];
  if (actionType === "list_recent_tasks") grants = ["team:manage", "command:read", "deploy:read", "backup:read"];
  else if (actionType === "get_server_diagnosis") grants = diagnosisRead.optionalTokenPermissions;
  else if (actionType === "get_command_result") grants = ["command:approve"];
  else return undefined;
  return {
    userId: viewer.userId,
    teamId: viewer.currentTeamId ?? null,
    admin: isGlobalTeamManager(viewer),
    grants: grants.filter((permission) => sessionHasPermission(viewer, permission)),
  };
}

/**
 * The tools the model is offered in this mode: only those the account may call. A viewer without server:ssh was
 * otherwise sent read tools, called them, and got "no permission".
 */
export function offeredTools(mode: AiAutomationMode, session: HostedActionSession) {
  return getOpenAIToolsFormat(mode, (tool) => !missingHostedPermission(session, tool.actionType));
}

export function permissionDeniedMessage(
  actionType: string,
  locale: Locale = "zh",
): string {
  const perm = requiredPermissionForAction(actionType);
  if (perm === "server:read")
    return t("backend.ai.permissionDenied.serverRead", locale);
  if (actionType === "list_backups")
    return t("backend.ai.permissionDenied.backupRead", locale);
  if (actionType === "run_playbook")
    return t("backend.ai.permissionDenied.playbookRun", locale);
  if (actionType === "query_traffic")
    return t("backend.ai.permissionDenied.healthRead", locale);
  if (actionType === "list_scheduled_tasks" || actionType === "manage_cron")
    return t("backend.ai.permissionDenied.scheduledTaskManage", locale);
  if (actionType === "search_knowledge")
    return t("backend.ai.permissionDenied.aiChat", locale);
  return t("backend.ai.permissionDenied.required", locale, {
    permission: perm,
  });
}

/** Actions on the platform's own records: no server is bound to their cards. */
export const SERVERLESS_ACTION_TYPES: ReadonlySet<string> = new Set(
  HOSTED_TOOLS.filter((tool) => tool.target === "platform").map((tool) => tool.actionType),
);

/** An action some tool has: a stored card of any other type is not run. */
export function isHostedActionType(actionType: string): actionType is HostedActionType {
  return getToolByActionType(actionType) !== undefined;
}

/** Servers named back to the model when a name or address fits several. */
const SERVER_QUERY_CANDIDATES = 6;

export async function resolveServerId(args: Record<string, unknown>, session: HostedActionSession): Promise<string | null> {
  const explicitId = typeof args.serverId === "string" ? args.serverId.trim() : "";
  const teamFilter = serverTeamWhere(sessionForTeamScope(session)!);
  if (explicitId) {
    const owned = await prisma.server.findFirst({ where: { id: explicitId, ...teamFilter }, select: { id: true } });
    return owned?.id ?? null;
  }
  const query = typeof args.serverQuery === "string" ? args.serverQuery.trim() : "";
  if (!query) return null;
  // A name or address picks one server or none, as a playbook name does below. It used to take whichever
  // server the database returned first among all that contained the text ("web" with web-1 and web-2, and "%"
  // matched every server), so a status was read from, or a change proposed for, a server nobody had named.
  const select = { id: true, name: true, host: true, teamId: true } as const;
  const exact = await prisma.server.findMany({
    where: { AND: [teamFilter, { OR: [{ id: query }, { name: query }, { host: query }] }] },
    select,
    orderBy: { name: "asc" },
    take: SERVER_QUERY_CANDIDATES,
  });
  if (exact.length === 1) return exact[0]!.id;
  const literal = escapeLikeLiteral(query);
  const candidates = exact.length > 1 ? exact : await prisma.server.findMany({
    where: { AND: [teamFilter, { OR: [{ name: { contains: literal, mode: "insensitive" } }, { host: { contains: literal, mode: "insensitive" } }] }] },
    select,
    orderBy: { name: "asc" },
    take: SERVER_QUERY_CANDIDATES,
  });
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.id;
  // Told to the model, which can then ask the user or pass the id of the one that is meant.
  throw new HostedServerDisclosureError(
    t("backend.ai.serverQueryAmbiguous", {
      query,
      servers: candidates.map((server) => `${server.name} (${server.host}, id ${server.id})`).join("; "),
    }),
    candidates.map((server) => ({ id: server.id, teamId: server.teamId ?? null })),
  );
}

export async function resolvePlaybookId(args: Record<string, unknown>, session: HostedActionSession) {
  // Strict: the assistant resolves a playbook in order to run it, and a
  // `teamId: null` playbook replays frozen server ids the caller may not own.
  const teamFilter = activeCustomerTeamWhere(sessionForTeamScope(session)!);
  const explicitId = typeof args.playbookId === "string" ? args.playbookId.trim() : "";
  if (explicitId) {
    return prisma.playbook.findFirst({ where: { id: explicitId, ...teamFilter }, select: { id: true, name: true, steps: true, enabled: true, teamId: true, chainRetry: true } });
  }
  const name = typeof args.playbookName === "string" ? args.playbookName.trim() : "";
  if (!name) return null;
  // A name picks one playbook or none. It used to take the most recently updated of everything that contained the
  // text (and "%" matched them all), so what the user confirmed by name could be another playbook than the one run.
  const select = { id: true, name: true, steps: true, enabled: true, teamId: true, chainRetry: true } as const;
  const named = await prisma.playbook.findMany({ where: { AND: [teamFilter, { OR: [{ id: name }, { name }] }] }, select, take: 2 });
  if (named.length > 0) return named.length === 1 ? named[0]! : null;
  const similar = await prisma.playbook.findMany({
    where: { AND: [teamFilter, { name: { contains: escapeLikeLiteral(name) } }] },
    select,
    orderBy: { updatedAt: "desc" },
    take: 2,
  });
  return similar.length === 1 ? similar[0]! : null;
}

/**
 * The answer for a hosted tool a Windows target cannot run: which tools it can (Agent-managed Windows servers
 * support only fixed status/service probes and the reviewed command itself).
 */
export function windowsToolUnsupportedMessage(actionType: string, locale?: Locale): string {
  // Named as the model calls them (get_server_status, not the get_status action type).
  const toolName = (type: string) => HOSTED_TOOLS.find((tool) => tool.actionType === type && tool.kind !== "page_only")?.name ?? type;
  return t("backend.ai.windowsToolUnsupported", locale ?? "zh", {
    tool: toolName(actionType),
    tools: HOSTED_TOOLS.filter((tool) => tool.windows && tool.kind !== "page_only").map((tool) => tool.name).join(", "),
  });
}

/** True when a hosted tool can run on a Windows (Agent) target at all. */
export function windowsSupportsAction(actionType: string): boolean {
  return getToolByActionType(actionType)?.windows === true;
}

export type HostedCommandTarget = {
  id: string;
  name: string;
  host: string;
  teamId: string | null;
  operatingSystem: string;
  managementMode: string;
  policyTags: string[];
  /** The endpoint identity of the row as it was resolved (hosted-endpoint.ts), frozen on the card. */
  endpointFingerprint: string;
};

/** The rollout a multi-target AI command runs with: canary and stop-on-failure on by default. */
export type HostedRollout = { canaryFirst: boolean; maxConcurrency: number; stopOnFailure: boolean };

export function normalizeHostedRollout(args: Record<string, unknown>, targetCount: number): HostedRollout {
  return {
    canaryFirst: typeof args.canaryFirst === "boolean" ? args.canaryFirst : targetCount > 1,
    maxConcurrency: clampRolloutConcurrency(
      typeof args.maxConcurrency === "number" ? args.maxConcurrency : undefined,
      DEFAULT_AI_ROLLOUT_CONCURRENCY,
    ),
    stopOnFailure: typeof args.stopOnFailure === "boolean" ? args.stopOnFailure : true,
  };
}

/**
 * The rollout both automatic decisions of a card weigh (in the stream and in the command transaction): every run
 * over several servers is decided with the one it will get, the staged default when the model left the flags out.
 */
export function decisionRollout(params: Record<string, unknown>, targetIds: readonly string[]): { rollout?: HostedRollout } {
  return Array.isArray(params.serverIds) || targetIds.length > 1 ? { rollout: normalizeHostedRollout(params, targetIds.length) } : {};
}

/** Ordered, unique target ids the model named in `serverIds`, or an error to hand back to it. */
export function normalizeHostedServerIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AI_COMMAND_TARGETS) {
    throw new HostedNonDisclosingError(t("backend.ai.multiTargetCount", { max: MAX_AI_COMMAND_TARGETS }));
  }
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters"));
    const id = value.trim();
    if (ids.includes(id)) throw new HostedNonDisclosingError(t("backend.ai.multiTargetDuplicate", { id }));
    ids.push(id);
  }
  return ids;
}

/**
 * Resolve the ordered targets of a multi-server AI command, all or nothing: every id must be an enabled server
 * the account may connect to, all of one customer and one operating system, and Windows targets must be
 * Agent-managed (they have no SSH channel). The order the model gave is kept: the first target is the canary.
 */
export async function resolveHostedCommandTargets(
  ids: readonly string[],
  session: HostedActionSession,
): Promise<HostedCommandTarget[]> {
  const scope = sessionForTeamScope(session);
  const rows = await prisma.server.findMany({
    where: { id: { in: [...ids] }, enabled: true, AND: [scope ? serverTeamWhere(scope, "connect") : { teamId: null }] },
    select: { ...HOSTED_ENDPOINT_SELECT, name: true, policyTags: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new HostedNonDisclosingError(t("backend.ai.multiTargetUnavailable", { ids: missing.join(", ") }));
  }
  const targets = ids.map((id) => {
    const row = byId.get(id)!;
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      teamId: row.teamId ?? null,
      operatingSystem: row.operatingSystem ?? "LINUX",
      managementMode: row.managementMode ?? "DIRECT",
      policyTags: Array.isArray(row.policyTags) ? row.policyTags : [],
      endpointFingerprint: hostedEndpointFingerprint(row),
    };
  });
  const teamId = targets[0]!.teamId;
  if (targets.some((target) => target.teamId !== teamId)) {
    throw new HostedNonDisclosingError(t("backend.ai.multiTargetSingleCustomer"));
  }
  const operatingSystem = targets[0]!.operatingSystem;
  if (targets.some((target) => target.operatingSystem !== operatingSystem)) {
    throw new HostedNonDisclosingError(t("backend.ai.multiTargetMixedOs"));
  }
  const unmanaged = targets.filter((target) => target.operatingSystem === "WINDOWS" && target.managementMode !== "AGENT");
  if (unmanaged.length > 0) {
    throw new HostedServerDisclosureError(
      t("backend.ai.windowsRequiresAgent", { name: unmanaged.map((target) => target.name).join(", ") }),
      unmanaged.map((target) => ({ id: target.id, teamId: target.teamId ?? null })),
    );
  }
  return targets;
}

type HostedRelease = "AI_MODE_AUTO" | "AI_MODE_FULL_AUTO" | "SELF_REVIEW" | "REVIEWER" | "REQUESTER_CONFIRMED";

// The trusted release decision is available only when submitting a reviewed proposal.
export function releasedAssistantTitle(title: string, source?: HostedRelease) {
  const release = t(`backend.ai.commandRelease.${source ?? "submitted"}`);
  return commandRequestTitle(`${release} · `, title);
}

const commandActionLabels: Partial<Record<HostedActionType, string>> = {
  execute_command: "backend.ai.commandAction.execute",
  restart_service: "backend.ai.commandAction.restart",
  modify_config: "backend.ai.commandAction.modify",
  rollback_config: "backend.ai.commandAction.rollback",
  deploy_docker: "backend.ai.commandAction.deploy",
};

export async function buildAssistantCommandRequestPayload(input: {
  tool: HostedTool;
  args: Record<string, unknown>;
  userId: string;
  serverId: string;
  teamId?: string | null;
}) {
  const multi = input.tool.actionType === "execute_command" && Array.isArray(input.args.serverIds);
  let serverIds = [input.serverId];
  let server: { operatingSystem: string; osDialect: string | null; username: string; teamId: string | null } | null;
  if (multi) {
    // Every frozen target is checked again in its customer: one missing, moved or changed server refuses all.
    serverIds = normalizeHostedServerIds(input.args.serverIds);
    const rows = await prisma.server.findMany({
      where: { id: { in: serverIds }, teamId: input.teamId ?? null },
      select: { id: true, operatingSystem: true, osDialect: true, username: true, teamId: true },
    });
    if (rows.length !== serverIds.length) throw new HostedNonDisclosingError(t("backend.ai.serverNotFoundOrOutsideTeamScope"));
    if (new Set(rows.map((row) => row.operatingSystem)).size > 1) {
      throw new HostedNonDisclosingError(t("backend.ai.multiTargetMixedOs"));
    }
    server = rows.find((row) => row.id === serverIds[0]) ?? null;
  } else {
    server = await prisma.server.findFirst({
      where: { id: input.serverId, teamId: input.teamId ?? null },
      select: { operatingSystem: true, osDialect: true, username: true, teamId: true },
    });
  }
  if (!server) throw new HostedNonDisclosingError(t("backend.ai.serverNotFoundOrOutsideTeamScope"));
  const dialect = server.osDialect ? deserializeDialect(server.osDialect) : undefined;
  const { buildCommand } = await import("./hosted-command-builder");
  const command = buildCommand(input.tool.actionType, input.args, dialect, server.operatingSystem, sudoFor(server));
  if (!command) {
    if (server.operatingSystem === "WINDOWS") throw new HostedNonDisclosingError(windowsToolUnsupportedMessage(input.tool.actionType));
    throw new HostedNonDisclosingError(t("backend.ai.invalidActionParameters"));
  }
  // The model's own words, cut to what a command request takes: a longer reason failed the request after the
  // person had confirmed the action.
  const reason = (typeof input.args.reason === "string" && input.args.reason.trim()
    ? input.args.reason.trim()
    : t("backend.ai.assistantRequestReason")).slice(0, COMMAND_REASON_MAX_LENGTH);
  const teamId = input.teamId ?? server.teamId;
  const action = t(commandActionLabels[input.tool.actionType] ?? "backend.ai.commandAction.execute");
  return {
    // No target: request lists, notifications and audit details show the title to readers who may not see every
    // target, and each page names the targets its reader may see.
    title: t("backend.ai.assistantRequestTitle", { action }),
    command,
    reason,
    requesterId: input.userId,
    serverIds,
    submissionMode: "assistant" as const,
    teamId,
    // A single-target request is built exactly as before; only a multi-target run carries a rollout.
    ...(multi ? normalizeHostedRollout(input.args, serverIds.length) : {}),
  };
}
