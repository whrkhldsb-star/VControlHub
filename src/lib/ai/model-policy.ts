export interface AiModelInfo {
  id: string;
  name: string;
  owned_by?: string;
  /** Whether this model supports vision/image input */
  vision?: boolean;
  /** Max context tokens if reported */
  context_length?: number;
  /** Detailed capabilities of the model */
  capabilities?: ModelCapabilities;
}

export interface ModelCapabilities {
  /** Can accept image inputs */
  vision: boolean;
  /** Can accept PDF/document files */
  document: boolean;
  /** Can accept video inputs */
  video: boolean;
  /** Can accept audio inputs */
  audio: boolean;
}

/** Detect detailed capabilities of a model from its ID */
export function detectModelCapabilities(modelId: string): ModelCapabilities {
  const v = modelId.toLowerCase();

  // o1/o3/o4 vision: only specific variants support images
  const isO1Vision = v.includes("o1") && !v.includes("o1-mini") && !v.includes("o1-preview") && v.includes("o1-");
  const isO3Vision = v.includes("o3") && !v.includes("o3-mini");
  const isO4Vision = v.includes("o4");

  // Every Claude since Claude 3 reads images and PDFs, under either naming
  // scheme ("claude-3-5-sonnet", "claude-sonnet-4-5", "claude-opus-5-5"): the
  // list below only knew "claude-3"/"claude-4", so current models showed no
  // image support and attachments were refused.
  const modernClaude = /claude-(?:3|opus|sonnet|haiku|fable|mythos)/.test(v);

  // Vision: models that can accept images
  const vision =
    modernClaude ||
    v.includes("vision") ||
    v.includes("gpt-4o") ||
    v.includes("gpt-4-turbo") ||
    v.includes("gpt4-turbo") ||
    v.includes("gpt-4e") ||
    v.includes("claude-3") ||
    v.includes("claude-3.5") ||
    v.includes("claude-4") ||
    v.includes("gemini") ||
    v.includes("qwen-vl") ||
    v.includes("qwen2-vl") ||
    v.includes("qwen2.5-vl") ||
    v.includes("glm-4v") ||
    v.includes("llava") ||
    v.includes("internvl") ||
    v.includes("cogvlm") ||
    v.includes("minicpm-v") ||
    v.includes("pixtral") ||
    isO1Vision ||
    isO3Vision ||
    isO4Vision ||
    v.includes("deepseek-vl") ||
    v.includes("yi-vision");

  // Document: models that can parse PDF/docs natively
  const document =
    (modernClaude && !/claude-3-(?:opus|sonnet|haiku)/.test(v)) ||
    v.includes("gemini-1.5") ||
    v.includes("gemini-2") ||
    v.includes("gemini-pro") ||
    v.includes("claude-3.5-sonnet") ||
    v.includes("claude-3.5-haiku") ||
    v.includes("claude-4") ||
    v.includes("gpt-4o") ||
    isO1Vision ||
    isO3Vision ||
    isO4Vision;

  // Video: models that can process video frames
  const video =
    v.includes("gemini-1.5") ||
    v.includes("gemini-2") ||
    v.includes("gemini-pro") ||
    v.includes("qwen2-vl") ||
    v.includes("qwen2.5-vl") ||
    v.includes("gpt-4o") ||
    v.includes("claude-4");

  // Audio: models that can accept audio/speech input
  const audio =
    v.includes("gemini-2") ||
    v.includes("gpt-4o-audio") ||
    v.includes("gpt-4o-realtime") ||
    isO4Vision;

  return { vision, document, video, audio };
}

/* ── Chat Proxy ─────────────────────────────────────────────── */

/**
 * The sampling fields an Anthropic model accepts. Claude 4.7 and later (the
 * Claude 5 family included) answer any `temperature`/`top_p` with a 400, and
 * Opus 4.1 and the 4.5/4.6 models refuse the two together: always sending
 * both made every current Claude model fail. Claude 3 and 4.0 take both. A
 * model that is not named Claude (an Anthropic-compatible endpoint of another
 * vendor) keeps them as before.
 */
export function anthropicSamplingParams(model: string, temperature: number, topP: number): { temperature?: number; top_p?: number } {
  const id = model.toLowerCase();
  if (!id.includes("claude")) return { temperature, top_p: topP };
  if (/claude-3/.test(id)) return { temperature, top_p: topP };
  const named = /claude-(?:opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id);
  if (named && Number(named[1]) === 4) {
    const minor = Number(named[2] ?? 0);
    if (minor === 0) return { temperature, top_p: topP };
    if (minor <= 6) return { temperature };
  }
  return {};
}

export interface CompletionOptions {
  model: string;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  stream?: boolean;
}

/** The native OpenAI endpoint and its compatible peers accept different fields. */
export function chatCompletionFields(providerType: string, req: CompletionOptions) {
  const stream = req.stream ?? true;
  const streamFields = {
    stream,
    ...(stream && providerType === "OPENAI" && { stream_options: { include_usage: true } }),
  };
  // OpenAI reasoning models refuse both max_tokens and non-default sampling.
  if (providerType === "OPENAI" && /^(o\d|gpt-5)/i.test(req.model)) {
    return { max_completion_tokens: req.max_tokens ?? 4096, ...streamFields };
  }
  return {
    max_tokens: req.max_tokens ?? 4096,
    temperature: req.temperature ?? 0.7,
    top_p: req.top_p ?? 1.0,
    ...(providerType !== "GOOGLE" && {
      frequency_penalty: req.frequency_penalty ?? 0,
      presence_penalty: req.presence_penalty ?? 0,
    }),
    ...streamFields,
  };
}
