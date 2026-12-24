import { isAbortError } from "@/lib/errors/adapters";
import type { AiToolCall } from "./chat-message-payload";
import { sanitizeProviderErrorDetail } from "./provider-errors";

type ProviderType = "ANTHROPIC" | string;

/**
 * The provider's answer could not be read to its end. `closed`: the connection went; `stalled` and `timeout`: it was
 * waited for in vain; `too_large`: it sent more than an answer can be; `failed`: it said so itself, `detail` with its reason.
 */
export class ProviderStreamError extends Error {
  readonly detail: string | null;
  readonly seconds: number;

  constructor(readonly kind: "closed" | "stalled" | "timeout" | "too_large" | "failed", message: string, options: ErrorOptions & { detail?: string | null; seconds?: number } = {}) {
    super(message, options);
    this.detail = options.detail ?? null;
    this.seconds = options.seconds ?? 0;
  }
}

export type ChatStreamEvent =
  { type: "content"; content: string } | { type: "reasoning"; content: string };

export type ChatStreamState = {
  content: string;
  reasoning: string;
  inputTokens: number;
  outputTokens: number;
  toolCalls: AiToolCall[];
  readError?: unknown;
};

type MutableChatStreamState = Omit<ChatStreamState, "toolCalls"> & {
  toolCalls: Array<AiToolCall | undefined>;
  /** Where the call a provider numbers `index` is kept, when that is not `index` itself (see applyOpenAiEvent). */
  openAiSlots: Map<number, number>;
  openAiLastSlot?: number;
  emptyAnthropicInputs: Set<number>;
};

type JsonRecord = Record<string, unknown>;

const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_TEXT_CHARS = 200_000;
const MAX_TOOL_INDEX = 1023;

function appendBounded(current: string, chunk: string): { next: string; emitted: string } {
  const remaining = MAX_STREAM_TEXT_CHARS - current.length;
  if (remaining <= 0) return { next: current, emitted: "" };
  const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
  return { next: current + slice, emitted: slice };
}

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object"
    ? (value as JsonRecord)
    : undefined;
}

/** The text of a reply that was not streamed, in either protocol, and whether it stopped at its token limit. */
export function providerReplyText(payload: unknown): { text: string; truncated: boolean } {
  const reply = record(payload);
  const choice = record(Array.isArray(reply?.choices) ? reply.choices[0] : undefined);
  const openAiText = record(choice?.message)?.content;
  const anthropicText = (Array.isArray(reply?.content) ? reply.content : [])
    .map(record)
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part!.text as string)
    .join("\n");
  return { text: (typeof openAiText === "string" ? openAiText : anthropicText).trim(), truncated: choice?.finish_reason === "length" };
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function toolIndex(value: unknown, fallback: number): number {
  const index = numberValue(value);
  if ((index ?? fallback) > MAX_TOOL_INDEX) {
    throw new ProviderStreamError("too_large", "AI provider returned too many tool calls");
  }
  return index !== undefined && Number.isInteger(index) && index >= 0
    ? index
    : fallback;
}

function applyAnthropicEvent(
  event: JsonRecord,
  state: MutableChatStreamState,
  emit: (event: ChatStreamEvent) => void,
): void {
  const type = stringValue(event.type);
  const delta = record(event.delta);

  if (type === "content_block_delta") {
    // Support the official Anthropic shape (`delta.text`) and the nested shape
    // returned by some compatible gateways (`delta.delta.text`).
    const text =
      stringValue(delta?.text) || stringValue(record(delta?.delta)?.text);
    if (text) {
      const bounded = appendBounded(state.content, text);
      state.content = bounded.next;
      if (bounded.emitted) emit({ type: "content", content: bounded.emitted });
    }

    const thinking = stringValue(delta?.thinking);
    if (thinking) {
      const bounded = appendBounded(state.reasoning, thinking);
      state.reasoning = bounded.next;
      if (bounded.emitted) emit({ type: "reasoning", content: bounded.emitted });
    }

    const partialJson = stringValue(delta?.partial_json);
    if (partialJson) {
      const index = toolIndex(
        event.index,
        Math.max(0, state.toolCalls.length - 1),
      );
      const call = state.toolCalls[index];
      if (call) call.function.arguments += partialJson;
    }
    return;
  }

  // Keep compatibility with gateways that expose thinking as a top-level event.
  if (type === "thinking_delta") {
    const thinking = stringValue(delta?.thinking);
    if (thinking) {
      const bounded = appendBounded(state.reasoning, thinking);
      state.reasoning = bounded.next;
      if (bounded.emitted) emit({ type: "reasoning", content: bounded.emitted });
    }
    return;
  }

  if (type === "content_block_start") {
    const block = record(event.content_block);
    if (block?.type === "tool_use") {
      const index = toolIndex(event.index, state.toolCalls.length);
      const initialInput = record(block.input);
      if (initialInput && !Array.isArray(initialInput) && !Object.keys(initialInput).length) state.emptyAnthropicInputs.add(index);
      else state.emptyAnthropicInputs.delete(index);
      state.toolCalls[index] = {
        id: stringValue(block.id),
        type: "function",
        function: {
          name: stringValue(block.name),
          arguments:
            initialInput && Object.keys(initialInput).length > 0
              ? JSON.stringify(initialInput)
              : "",
        },
      };
    }
    return;
  }

  if (type === "content_block_stop") {
    const index = toolIndex(event.index, Math.max(0, state.toolCalls.length - 1));
    const call = state.toolCalls[index];
    if (state.emptyAnthropicInputs.delete(index) && call && !call.function.arguments) call.function.arguments = "{}";
  }
  if (type === "message_start") {
    const usage = record(record(event.message)?.usage);
    state.inputTokens = numberValue(usage?.input_tokens) ?? state.inputTokens;
  } else if (type === "message_delta") {
    const usage = record(event.usage);
    state.outputTokens =
      numberValue(usage?.output_tokens) ?? state.outputTokens;
  }
}

function applyOpenAiEvent(
  event: JsonRecord,
  state: MutableChatStreamState,
  emit: (event: ChatStreamEvent) => void,
): void {
  const choices = Array.isArray(event.choices) ? event.choices : [];
  const delta = record(record(choices[0])?.delta);
  const reasoning = stringValue(delta?.reasoning_content);
  const content = stringValue(delta?.content);

  if (reasoning) {
    const bounded = appendBounded(state.reasoning, reasoning);
    state.reasoning = bounded.next;
    if (bounded.emitted) emit({ type: "reasoning", content: bounded.emitted });
  }
  if (content) {
    const bounded = appendBounded(state.content, content);
    state.content = bounded.next;
    if (bounded.emitted) emit({ type: "content", content: bounded.emitted });
  }

  // OpenAI starts a call with its id and index, then sends fragments under that index. Compatible providers
  // differ: Gemini sends no index, some number every call 0, some repeat the id on each fragment. Read by the
  // index alone, a second call replaced the first, a repeated id threw away what had been collected, and a
  // fragment without an index was dropped. A call is therefore known by its id, and a fragment without one
  // belongs to the call last identified under its index (or last identified at all without an index).
  const deltas = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
  for (const value of deltas) {
    const toolCall = record(value);
    if (!toolCall) continue;
    const fn = record(toolCall.function);
    const id = stringValue(toolCall.id);
    const numbered = numberValue(toolCall.index);
    const providerIndex = numbered !== undefined && Number.isInteger(numbered) && numbered >= 0 ? numbered : undefined;
    if (providerIndex !== undefined && providerIndex > MAX_TOOL_INDEX) {
      throw new ProviderStreamError("too_large", "AI provider returned too many tool calls");
    }

    if (id) {
      const previous = state.toolCalls.findIndex((call) => call?.id === id);
      const known = state.toolCalls[previous];
      if (known) {
        if (providerIndex !== undefined) state.openAiSlots.set(providerIndex, previous);
        state.openAiLastSlot = previous;
        if (!known.function.name) known.function.name = stringValue(fn?.name);
        known.function.arguments += stringValue(fn?.arguments);
        continue;
      }
      const wanted = providerIndex ?? state.toolCalls.length;
      // The index already holds another call: keep both.
      const slot = state.toolCalls[wanted] ? state.toolCalls.length : wanted;
      if (slot > MAX_TOOL_INDEX) throw new ProviderStreamError("too_large", "AI provider returned too many tool calls");
      state.toolCalls[slot] = {
        id,
        type: "function",
        function: {
          name: stringValue(fn?.name),
          arguments: stringValue(fn?.arguments),
        },
      };
      if (providerIndex !== undefined) state.openAiSlots.set(providerIndex, slot);
      state.openAiLastSlot = slot;
      continue;
    }

    const slot = providerIndex === undefined
      ? state.openAiLastSlot ?? -1
      : (state.openAiSlots.get(providerIndex) ?? providerIndex);
    const current = state.toolCalls[slot];
    if (current) {
      state.openAiLastSlot = slot;
      current.function.name += stringValue(fn?.name);
      current.function.arguments += stringValue(fn?.arguments);
    }
  }

  const usage = record(event.usage);
  state.inputTokens = numberValue(usage?.prompt_tokens) ?? state.inputTokens;
  state.outputTokens =
    numberValue(usage?.completion_tokens) ?? state.outputTokens;
}

export async function consumeProviderChatStream(input: {
  body: ReadableStream<Uint8Array>;
  providerType: ProviderType;
  onEvent: (event: ChatStreamEvent) => void;
  signal?: AbortSignal;
  /**
   * Total-duration cap on the whole read. Long streaming replies legitimately
   * run for minutes, so callers should pass a generous value (or prefer
   * `idleTimeoutMs`) — a short total cap truncates healthy responses.
   */
  timeoutMs?: number;
  /**
   * Idle watchdog: abort when no chunk arrives for this long. The timer resets
   * on every received chunk, so a steadily-dripping stream is never cut while
   * a black-holed one is bounded.
   */
  idleTimeoutMs?: number;
  /** Alias for {@link timeoutMs}; both set means the larger one wins. */
  totalTimeoutMs?: number;
}): Promise<ChatStreamState> {
  const state: MutableChatStreamState = {
    content: "",
    reasoning: "",
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: [],
    openAiSlots: new Map(),
    emptyAnthropicInputs: new Set(),
  };
  const reader = input.body.getReader();
  let timedOut = false;
  let stalled = false;
  let finished = false;
  let reachedEof = false;
  let receivedBytes = 0;
  let cancelRequested = false;
  const cancelReader = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    void reader.cancel().catch(() => undefined);
  };
  const totalTimeoutMs = Math.max(input.timeoutMs ?? 0, input.totalTimeoutMs ?? 0);
  const total = totalTimeoutMs
    ? setTimeout(() => {
        timedOut = true;
        cancelReader();
      }, totalTimeoutMs)
    : undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
  };
  const idleTimeoutMs = input.idleTimeoutMs ?? 0;
  const resetIdleTimer = () => {
    if (!idleTimeoutMs) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      stalled = true;
      cancelReader();
    }, idleTimeoutMs);
  };
  resetIdleTimer();
  if (input.signal?.aborted) cancelReader();
  input.signal?.addEventListener("abort", cancelReader, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let sawFinishReason = false;

  const consumeLine = (line: string) => {
    if (line.length > MAX_EVENT_CHARS) {
      throw new ProviderStreamError("too_large", "AI provider stream event is too large");
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trimStart();
    if (!data) return;
    if (data === "[DONE]") {
      finished = true;
      return;
    }
    let event: JsonRecord | undefined;
    try {
      event = record(JSON.parse(data));
    } catch {
      // A malformed provider chunk must not terminate an otherwise valid stream.
      return;
    }
    if (!event) return;
    if (event.error || event.type === "error") {
      throw new ProviderStreamError("failed", "AI provider stream failed", { detail: sanitizeProviderErrorDetail(data) });
    }
    if (input.providerType === "ANTHROPIC") {
      if (event.type === "message_stop") finished = true;
      else {
        if (event.type === "message_delta" && record(event.delta)?.stop_reason) sawFinishReason = true;
        applyAnthropicEvent(event, state, input.onEvent);
      }
    } else {
      const choices = Array.isArray(event.choices) ? event.choices : [];
      if (choices.some((choice) => record(choice)?.finish_reason)) sawFinishReason = true;
      applyOpenAiEvent(event, state, input.onEvent);
    }
  };

  let readError: unknown;
  try {
    while (!finished && !cancelRequested) {
      // Cancelling resolves a pending read: a read that fails is the connection breaking, unless the request was aborted.
      const { done, value } = await reader.read().catch((error: unknown) => {
        if (isAbortError(error) || input.signal?.aborted) throw error;
        throw new ProviderStreamError("closed", "AI provider connection closed while the answer was read", { cause: error });
      });
      if (cancelRequested) break;
      // Any read resolution is forward progress: re-arm the idle watchdog.
      resetIdleTimer();
      if (done) {
        reachedEof = true;
        buffer += decoder.decode();
        if (buffer) consumeLine(buffer);
        break;
      }
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_STREAM_BYTES) {
        throw new ProviderStreamError("too_large", "AI provider stream is too large");
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        consumeLine(line);
        if (finished || cancelRequested) break;
      }
      if (!finished && buffer.length > MAX_EVENT_CHARS) {
        throw new ProviderStreamError("too_large", "AI provider stream event is too large");
      }
    }
  } catch (error) {
    readError = error;
  } finally {
    if (total) clearTimeout(total);
    clearIdleTimer();
    input.signal?.removeEventListener("abort", cancelReader);
    if (!reachedEof) cancelReader();
    reader.releaseLock();
  }
  if (stalled && !readError) {
    readError = new ProviderStreamError("stalled", `AI provider stream stalled for ${idleTimeoutMs / 1000} seconds without data`, { seconds: idleTimeoutMs / 1000 });
  }
  if (timedOut && !readError) {
    readError = new ProviderStreamError("timeout", `AI provider stream timed out after ${totalTimeoutMs / 1000} seconds`, { seconds: totalTimeoutMs / 1000 });
  }
  // A body that simply ends, with no [DONE], finish_reason or message_stop,
  // was cut off (a gateway closing early): the partial answer must not be
  // reported as a completed one.
  if (reachedEof && !finished && !sawFinishReason && !readError && !cancelRequested) {
    readError = new ProviderStreamError("closed", "AI provider stream ended before the response was complete");
  }
  if (input.signal?.aborted && !readError) {
    readError = input.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
  }

  return {
    content: state.content,
    reasoning: state.reasoning,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    toolCalls: state.toolCalls.filter((call): call is AiToolCall =>
      Boolean(call),
    ),
    readError,
  };
}
