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
  "settingsClient.field.navigation.hiddenPages.label": "导航中隐藏的功能",
  "settingsClient.navigation.noneHidden": "全部显示",
  "settingsClient.schema.section.navigation.title": "导航里显示哪些功能",
  "settingsClient.schema.section.navigation.description": "取消勾选会从所有人的导航里隐藏入口，有权限的人仍可通过地址或链接打开页面。",
  "settingsClient.schema.section.navigation.saveMessage": "导航已更新。",
  "settingsClient.navigation.showPage": "显示{page}",
  "settingsClient.navigation.showAll": "全部显示",
};

export const en: Record<string, string> = {
  ...enEntries,
  ...pushEn,
  ...runtimeEn,
  ...offsiteEn,
  "settingsClient.field.navigation.hiddenPages.label": "Hidden navigation features",
  "settingsClient.navigation.noneHidden": "All shown",
  "settingsClient.schema.section.navigation.title": "Features in the navigation",
  "settingsClient.schema.section.navigation.description": "Unchecked pages disappear from everyone’s navigation, but anyone with permission can still open them by address or link.",
  "settingsClient.schema.section.navigation.saveMessage": "Navigation updated.",
  "settingsClient.navigation.showPage": "Show {page}",
  "settingsClient.navigation.showAll": "Show all",
};
