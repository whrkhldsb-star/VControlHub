/**
 * AI service — runtime layer: each provider's model discovery, and the chat request adapted to its wire format.
 * The writes that start an answer are in `./chat-messages`, the stored records in `./service-crud`.
 */
import type { AiProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AppError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { modelListRefusalMessage } from "./provider-errors";
import { allowsKeylessProvider, resolveDefaultProviderBaseUrl, fetchProviderModels, postProviderChat, providerApiRoot, trimProviderBaseUrl } from "./provider-http";

import { providerModelListSchema } from "./schema";
import { safeDecryptApiKey } from "./service-crud";
import { t } from "@/lib/i18n/service-translations";
import { assertImageOnlyAttachments, toAnthropicMessages } from "./anthropic-messages";
import { type AiModelInfo, type CompletionOptions, detectModelCapabilities, anthropicSamplingParams, chatCompletionFields } from "./model-policy";
export { type AiModelInfo, type ModelCapabilities, detectModelCapabilities, anthropicSamplingParams } from "./model-policy";

/* ── Model discovery ─────────────────────────────────────────── */

export async function fetchModelsFromCredentials(input: {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  type?: string;
}): Promise<AiModelInfo[]> {
  const baseUrl = trimProviderBaseUrl(input.baseUrl, resolveDefaultProviderBaseUrl(input.type));

  const rawModels = await fetchProviderModels({ apiKey: input.apiKey, baseUrl, type: input.type });
  const models = rawModels
    .map((m) => {
      const caps = detectModelCapabilities(m.id);
      return {
        id: m.id,
        name: m.name || m.id,
        owned_by: m.owned_by,
        vision: caps.vision,
        context_length: m.context_length,
        capabilities: caps,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return models;
}

/** A model known only by its id: capabilities read from the name. */
function namedModel(id: string): AiModelInfo {
  const caps = detectModelCapabilities(id);
  return { id, name: id, vision: caps.vision, capabilities: caps };
}

export type ProviderModelList = {
  models: AiModelInfo[];
  /** Set when the provider did not give its list: why, and `models` is then the list saved earlier. */
  fallbackReason?: string;
};

export async function fetchModelsFromProvider(providerId: string, userId: string): Promise<ProviderModelList> {
  const provider = await prisma.aiProvider.findFirst({
    where: { id: providerId, createdBy: userId, enabled: true },
  });
  if (!provider) throw new NotFoundError(t("backend.ai.providerNotFoundOrDisabled"));

  let models: AiModelInfo[];
  try {
    models = await fetchModelsFromCredentials({ apiKey: safeDecryptApiKey(provider.apiKey), baseUrl: provider.baseUrl, type: provider.type });
  } catch (error) {
    // The saved list stays usable, but never passes for the provider's answer: a revoked key looked valid.
    const saved = providerModelListSchema.parse(JSON.parse(provider.availableModels));
    const reason = modelListRefusalMessage(error) ?? (error instanceof AppError ? error.message : apiCopy("apiCopy.failed.to.fetch.model.list.d5934edd"));
    return { models: (saved.length > 0 ? saved : [provider.defaultModel]).map(namedModel), fallbackReason: reason };
  }

  // Cache the model list back to provider — only over the configuration it
  // came from: a list fetched from the old endpoint, arriving after the
  // provider was saved with a new one, overwrote the new list.
  if (models.length > 0) {
    await prisma.aiProvider.updateMany({
      where: { id: providerId, updatedAt: provider.updatedAt },
      data: { availableModels: JSON.stringify(models.map((m) => m.id)) },
    });
  }
  return { models: models.length > 0 ? models : [namedModel(provider.defaultModel)] };
}

export interface ChatCompletionRequest extends CompletionOptions {
  providerId: string;
  messages: Array<{
    role: "user" | "assistant" | "system" | "tool";
    content: string | Array<{ type: "text" | "image_url"; text?: string; image_url?: { url: string } }>;
    tool_call_id?: string; // for role=tool
    tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>; // for role=assistant
  }>;
  tools?: Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
}

export async function sendChatRequest(req: ChatCompletionRequest, userId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const provider = await prisma.aiProvider.findFirst({
    where: { id: req.providerId, createdBy: userId, enabled: true },
  });
  if (!provider) throw new NotFoundError(t("backend.ai.providerNotFoundOrDisabled"));

  return sendChatRequestToProvider(req, provider, signal);
}

export async function sendChatRequestToProvider(
  req: ChatCompletionRequest,
  provider: Pick<AiProvider, "apiKey" | "type" | "baseUrl">,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const rawApiKey = safeDecryptApiKey(provider.apiKey);
  const baseUrl = providerApiRoot(provider.baseUrl, provider.type);
  if (!rawApiKey && !allowsKeylessProvider(baseUrl, provider.type)) throw new ValidationError(t("backend.ai.apiKeyIsRequired"));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let url: string;
  let body: Record<string, unknown>;

  if (provider.type === "ANTHROPIC") {
    // ── Anthropic Messages API ──
    // https://docs.anthropic.com/en/api/messages
    url = `${baseUrl}/messages`;
    headers["x-api-key"] = rawApiKey;
    headers["anthropic-version"] = "2023-06-01";

    // Anthropic takes the system prompt as one field. Join every system
    // message in order: taking the first dropped the conversation's own
    // prompt whenever plan mode put its instructions ahead of it.
    const systemText = req.messages
      .filter((m) => m.role === "system" && typeof m.content === "string" && m.content.trim())
      .map((m) => m.content as string)
      .join("\n\n");
    const chatMessages = req.messages.filter((m) => m.role !== "system");

    // Tool calls, tool results and PDFs in the Messages API's own shape.
    const anthropicMessages = toAnthropicMessages(chatMessages, { nativeTools: Boolean(req.tools && req.tools.length > 0) });

    body = {
      model: req.model,
      messages: anthropicMessages,
      ...(systemText && { system: systemText }),
      max_tokens: req.max_tokens ?? 4096,
      ...anthropicSamplingParams(req.model, req.temperature ?? 0.7, req.top_p ?? 1.0),
      stream: req.stream ?? true,
      ...(req.tools && req.tools.length > 0 && {
        tools: req.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          input_schema: t.function.parameters,
        })),
      }),
    };
  } else {
    // ── OpenAI / OpenAI-compatible, and Gemini through its OpenAI-compatible endpoint ──
    url = `${baseUrl}/chat/completions`;
    if (rawApiKey) headers["Authorization"] = `Bearer ${rawApiKey}`;
    assertImageOnlyAttachments(req.messages);
    body = {
      model: req.model,
      messages: req.messages,
      ...chatCompletionFields(provider.type, req),
      // Function tools as they are: without them hosting could never call one through Gemini.
      ...(req.tools && req.tools.length > 0 && { tools: req.tools }),
    };
  }

  const startTime = Date.now();
  const response = await postProviderChat({
    url,
    body,
    headers,
    signal,
  });

  return { response, startTime, providerType: provider.type };
}
