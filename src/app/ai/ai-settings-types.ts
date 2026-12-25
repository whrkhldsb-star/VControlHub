import type { Dispatch, SetStateAction } from "react";

import type { AutomationMode } from "./ai-automation-mode";
import type { ModelInfo } from "./ai-types";

export interface SettingsFormState {
  model: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  topP: number;
  frequencyPenalty: number;
  presencePenalty: number;
  enableVision: boolean;
  hostingEnabled: boolean;
}

export interface SettingsPanelProps {
  settingsForm: SettingsFormState;
  setSettingsForm: Dispatch<SetStateAction<SettingsFormState>>;
  modelList: ModelInfo[];
  /** Why `modelList` is the provider's saved list rather than its answer; null when it answered. */
  modelsFallbackReason?: string | null;
  modelsLoading: boolean;
  modelDropdownOpen: boolean;
  setModelDropdownOpen: Dispatch<SetStateAction<boolean>>;
  modelSearch: string;
  setModelSearch: Dispatch<SetStateAction<string>>;
  currentModelSupportsVision: boolean;
  onSaveSettings: () => void;
  onRefreshModels: () => void;
  /** The effective mode of the saved conversation, or null while server tools are off. */
  currentMode: AutomationMode | null;
  /** Fold the panel away (the parent asks first when there are unsaved changes). */
  onClose?: () => void;
}
