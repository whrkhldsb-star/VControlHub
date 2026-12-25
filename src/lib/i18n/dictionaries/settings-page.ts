import { zh as zhEntries } from "./settings-page-zh";
import { en as enEntries } from "./settings-page-en";
import { zh as pushZh, en as pushEn } from "./settings-page-push";
import { zh as runtimeZh, en as runtimeEn } from "./settings-page-runtime";
import { zh as offsiteZh, en as offsiteEn } from "./offsite-settings";

export const zh: Record<string, string> = {
  ...zhEntries,
  ...pushZh,
  ...runtimeZh,
  ...offsiteZh,
};

export const en: Record<string, string> = {
  ...enEntries,
  ...pushEn,
  ...runtimeEn,
  ...offsiteEn,
};
