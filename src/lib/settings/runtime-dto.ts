/** Browser-safe wire types. The settings form treats server-provided keys as opaque strings. */
export type RuntimeSettingKeyDto = string;

export type RuntimeSettingSourceDto =
  | "database"
  | "environment"
  | "default"
  | "invalid-database";

export type RuntimeSettingSummaryDto = {
  key: RuntimeSettingKeyDto;
  label: string;
  unit: string;
  env: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  source: RuntimeSettingSourceDto;
  sourceLabel: string;
  applies: string;
  requiresRestart: boolean;
};
