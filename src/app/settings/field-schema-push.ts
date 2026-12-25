import { IconMessage } from "@/components/nav-icons";
import { parseWeChatService, PUSH_KEY_PATTERN, pushKeyFrom, QQ_OPEN_ID_PATTERN, type WeChatService } from "@/lib/settings/channel-values";
import type { SectionDef } from "./field-schema-core";

const off = (key: string) => (settings: Record<string, string>) => settings[key] !== "true";
const isWeChatOff = off("wechat.enabled");
const isQqOff = off("qq.enabled");

const KEY_HELPERS: Record<WeChatService, string> = {
  serverchan: "settingsClient.field.wechat.key.helper.serverchan",
  pushplus: "settingsClient.field.wechat.key.helper.pushplus",
  wecom: "settingsClient.field.wechat.key.helper.wecom",
};

/** Alerts to WeChat and QQ (lib/settings/push-transport.ts). */
export const PUSH_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "wechat",
    icon: IconMessage,
    titleKey: "settingsClient.schema.section.wechat.title",
    descriptionKey: (s) => (isWeChatOff(s) ? "settingsClient.schema.section.wechat.description.disabled" : "settingsClient.schema.section.wechat.description.enabled"),
    badgeKey: (s) => (isWeChatOff(s) ? "settingsClient.schema.badge.disabled" : "settingsClient.schema.badge.enabled"),
    badgeTone: (s) => (isWeChatOff(s) ? "neutral" : "success"),
    defaultOpen: false,
    asForm: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.wechat.saveMessage",
    headerSwitchKey: "wechat.enabled",
    testChannel: "wechat",
    fields: [
      { key: "wechat.enabled", labelKey: "settingsClient.field.wechat.enabled.label", type: "switch" },
      {
        key: "wechat.service",
        labelKey: "settingsClient.field.wechat.service.label",
        type: "select",
        defaultValue: "serverchan",
        disabled: isWeChatOff,
        options: [
          { value: "serverchan", labelKey: "settingsClient.option.wechat.serverchan" },
          { value: "pushplus", labelKey: "settingsClient.option.wechat.pushplus" },
          { value: "wecom", labelKey: "settingsClient.option.wechat.wecom" },
        ],
      },
      {
        key: "wechat.key",
        labelKey: "settingsClient.field.wechat.key.label",
        type: "password",
        placeholderKey: "settingsClient.field.wechat.key.placeholder",
        autoComplete: "off",
        disabled: isWeChatOff,
        helperTextKey: (s) => (isWeChatOff(s) ? "settingsClient.helper.wechat.disabledHint" : KEY_HELPERS[parseWeChatService(s["wechat.service"])]),
        riskLevel: "high",
        validate: (value) => (value && value !== "***" && !PUSH_KEY_PATTERN.test(pushKeyFrom(value)) ? { key: "settingsClient.validate.wechat.key.invalid" } : null),
      },
    ],
  },
  {
    id: "qq",
    icon: IconMessage,
    titleKey: "settingsClient.schema.section.qq.title",
    descriptionKey: (s) => (isQqOff(s) ? "settingsClient.schema.section.qq.description.disabled" : "settingsClient.schema.section.qq.description.enabled"),
    badgeKey: (s) => (isQqOff(s) ? "settingsClient.schema.badge.disabled" : "settingsClient.schema.badge.enabled"),
    badgeTone: (s) => (isQqOff(s) ? "neutral" : "success"),
    defaultOpen: false,
    asForm: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.qq.saveMessage",
    headerSwitchKey: "qq.enabled",
    testChannel: "qq",
    fields: [
      { key: "qq.enabled", labelKey: "settingsClient.field.qq.enabled.label", type: "switch" },
      {
        key: "qq.appId",
        labelKey: "settingsClient.field.qq.appId.label",
        type: "text",
        placeholderKey: "settingsClient.field.qq.appId.placeholder",
        autoComplete: "off",
        disabled: isQqOff,
        helperTextKey: (s) => (isQqOff(s) ? "settingsClient.helper.qq.disabledHint" : "settingsClient.field.qq.appId.helper"),
        validate: (value) => (/^\d{0,20}$/.test(value.trim()) ? null : { key: "settingsClient.validate.qq.appId.invalid" }),
      },
      {
        key: "qq.appSecret",
        labelKey: "settingsClient.field.qq.appSecret.label",
        type: "password",
        placeholderKey: "settingsClient.field.qq.appSecret.placeholder",
        autoComplete: "off",
        disabled: isQqOff,
        helperTextKey: (s) => (isQqOff(s) ? "settingsClient.helper.qq.disabledHint" : "settingsClient.field.qq.appSecret.helper"),
        riskLevel: "high",
      },
      {
        key: "qq.openId",
        labelKey: "settingsClient.field.qq.openId.label",
        type: "textarea",
        placeholderKey: "settingsClient.field.qq.openId.placeholder",
        disabled: isQqOff,
        helperTextKey: (s) => (isQqOff(s) ? "settingsClient.helper.qq.disabledHint" : "settingsClient.field.qq.openId.helper"),
        validate: (value) => {
          const invalid = value.split(/[\n,;，；]+/).map((id) => id.trim()).filter(Boolean).find((id) => !QQ_OPEN_ID_PATTERN.test(id));
          return invalid ? { key: "settingsClient.validate.qq.openId.invalid", params: { invalid } } : null;
        },
      },
    ],
  },
];
