"use client";

/**
 * useModelCapabilities
 *
 * Resolves a model's effective capabilities by first looking at the
 * server-reported list (preferred) and falling back to client-side name
 * detection for older / non-enumerated models.
 */
import { useMemo } from "react";
import type { ModelCapabilities, ModelInfo } from "../ai-types";
import { detectModelCapabilities } from "@/lib/ai/model-policy";

const EMPTY_CAPS: ModelCapabilities = {
  vision: false,
  document: false,
  video: false,
  audio: false,
};

export function useModelCapabilities(
  modelId: string | null | undefined,
  modelList: ModelInfo[]
): { caps: ModelCapabilities; supportsVision: boolean } {
  return useMemo(() => {
    if (!modelId) return { caps: EMPTY_CAPS, supportsVision: false };
    const serverModel = modelList.find((m) => m.id === modelId);
    const caps = serverModel?.capabilities ?? detectModelCapabilities(modelId);
    return { caps, supportsVision: caps.vision };
  }, [modelId, modelList]);
}
