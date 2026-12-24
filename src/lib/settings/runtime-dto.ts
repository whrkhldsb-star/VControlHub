/** Browser-safe wire types. The settings form treats server-provided keys as opaque strings. */
export type RuntimeSettingKeyDto = string;

export type RuntimeSettingSourceDto =
  | "database"
  | "environment"
  | "default"
  | "invalid-database";

export type RuntimeSettingSummaryDto = {
  key: RuntimeSettingKeyDto;
  unit: string;
  env: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  source: RuntimeSettingSourceDto;
  /** Dictionary key of the sentence that says when a change takes effect. */
  applies: string;
  requiresRestart: boolean;
};
