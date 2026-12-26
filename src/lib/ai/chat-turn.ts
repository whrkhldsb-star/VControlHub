import type { AiAutomationMode, Prisma } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import type { ApprovalPolicySnapshot } from "@/lib/settings/command-policy";
import type { Locale } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import type { AiToolCall, HistoryMessage } from "./chat-message-payload";
import type {
  DisclosedServerDependency,
  DisclosureActionRow,
  DisclosureCapability,
  DisclosureDependencies,
} from "./hosted-disclosure";
import type { KnowledgeBudget } from "./knowledge";
import type { getConversationById } from "./service";

export const chatLogger = createLogger("ai:chat");
export const SSE_HEARTBEAT_INTERVAL_MS = 10_000;
export const MAX_PERSISTED_ASSISTANT_CHARS = 200_000;

/**
 * Stream watchdogs use idle semantics, not total duration: a healthy long
 * reply can stream for many minutes, and the old 90s/30s total caps truncated
 * it mid-sentence. A stall (no chunk for IDLE) or a hard hang (TOTAL) is still
 * bounded — 10 minutes comfortably exceeds any provider's max generation time.
 */
export const STREAM_TOTAL_TIMEOUT_MS = 10 * 60_000;

export type ConversationForChat = Awaited<ReturnType<typeof getConversationById>>;

export type HostedStreamIdentity = {
  session: SessionPayload;
  reloadSession: () => Promise<SessionPayload | null>;
};

/** A disclosure the stream made, re-checked before every later release. `capability` overrides the action's. */
export type DisclosureScope = { actionType: string; teamId: string | null; serverIds: string[]; capability?: DisclosureCapability; knowledgeBases?: string[] | null; params?: string; listing?: string };

export type ToolResult = {
  toolCallId: string;
  toolName: string;
  result: unknown;
  needsApproval: boolean;
  actionId?: string;
};

/** Identity, policy and generation lease shared by every provider and tool round. */
type ChatTurn = HostedStreamIdentity & {
  userMessageId: string;
  leaseToken?: string;
  knowledgeBudget: KnowledgeBudget;
  conversationId: string;
  locale: Locale;
  automationMode: AiAutomationMode;
  /** The mode the conversation asks for (the stream runs in `automationMode`, which a ceiling may have lowered). */
  requestedMode?: AiAutomationMode;
  pinnedServerIds: readonly string[];
  policies: ApprovalPolicySnapshot;
  inlineWaitSeconds: number;
};

export type ChatStreamInput = ChatTurn & {
  signal?: AbortSignal;
  onStreamEnd?: () => void;
  firstQuestion?: string;
  upstream: Response;
  providerType: string;
  startTime: number;
  model: string;
  hostingEnabled: boolean;
  continuation?: boolean;
  providerId: string;
  /** Protected sources the request already carries (replayed history, knowledge excerpts). */
  historyDependencies: DisclosureDependencies;
  /** The hosted actions loaded with that history (their targets are frozen; grants are re-read). */
  historyActions: ReadonlyMap<string, DisclosureActionRow>;
  messages: HistoryMessage[];
  temperature: number;
  maxTokens: number;
  topP: number;
  frequencyPenalty: number;
  presencePenalty: number;
};

export type HostedToolInput = ChatTurn & {
  readDigests?: WeakMap<ToolResult, string>;
  disclosureScopes: DisclosureScope[];
  checkContext: (tx?: Prisma.TransactionClient) => Promise<void>;
  signal: AbortSignal;
  toolCalls: AiToolCall[];
  assistantMessageId: string;
  turnWaitDeadlineMs: number;
  mutatingStepsRef: { count: number };
  /** Sources this turn added to the model's context, recorded with every later reply of the turn. */
  turnSources: { actions: Set<string>; servers: DisclosedServerDependency[] };
  send: (payload: unknown) => void;
  sendComment: (comment: string) => void;
};
