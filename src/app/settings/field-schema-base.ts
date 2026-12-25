import { numberField, runtimeNumber, validateLogoUrl, type SectionDef } from "./field-schema-core";
import { PASSWORD_MIN_LENGTH } from "@/lib/settings/field-predicates";
import { IconGlobe, IconKey, IconSliders } from "@/components/nav-icons";

/** These numbers stand without a sentence of their own: what they mean is in their name and the line below the box. */
const shortNumber = (...field: Parameters<typeof runtimeNumber>) => ({ ...runtimeNumber(...field), helperTextKey: undefined });

export const BASE_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "platform",
    icon: IconGlobe,
    titleKey: "settingsClient.schema.section.platform.title",
    descriptionKey: "settingsClient.schema.section.platform.description",
    defaultOpen: true,
    saveMessageKey: "settingsClient.schema.section.platform.saveMessage",
    fields: [
      {
        key: "platform.name",
        labelKey: "settingsClient.field.platform.name.label",
        type: "text",
        placeholderKey: "settingsClient.field.platform.name.placeholder",
        helperTextKey: "settingsClient.field.platform.name.helper",
        validate: (value) => (value.trim() ? null : { key: "settingsClient.validate.platform.name.empty" }),
      },
      {
        key: "platform.logo",
        labelKey: "settingsClient.field.platform.logo.label",
        type: "text",
        placeholderKey: "settingsClient.field.platform.logo.placeholder",
        helperTextKey: "settingsClient.field.platform.logo.helper",
        validate: validateLogoUrl,
      },
      {
        key: "platform.defaultLocale",
        labelKey: "settingsClient.field.platform.defaultLocale.label",
        type: "select",
        defaultValue: "zh",
        options: [
          { value: "zh", labelKey: "settingsClient.option.locale.zh" },
          { value: "en", labelKey: "settingsClient.option.locale.en" },
        ],
        helperTextKey: "settingsClient.field.platform.defaultLocale.helper",
      },
      {
        key: "platform.defaultTheme",
        labelKey: "settingsClient.field.platform.defaultTheme.label",
        type: "select",
        defaultValue: "dark",
        options: [
          { value: "dark", labelKey: "settingsClient.option.theme.dark" },
          { value: "light", labelKey: "settingsClient.option.theme.light" },
        ],
        helperTextKey: "settingsClient.field.platform.defaultTheme.helper",
      },
    ],
  },
  {
    id: "password",
    icon: IconKey,
    titleKey: "settingsClient.schema.section.password.title",
    descriptionKey: "settingsClient.schema.section.password.description",
    defaultOpen: true,
    saveMessageKey: "settingsClient.schema.section.password.saveMessage",
    fields: [
      runtimeNumber("session.timeout", "high"),
      numberField("password.minLength", PASSWORD_MIN_LENGTH, "high"),
      { key: "password.requireUppercase", labelKey: "settingsClient.field.password.requireUppercase.label", type: "switch", riskLevel: "medium" },
      { key: "password.requireNumber", labelKey: "settingsClient.field.password.requireNumber.label", type: "switch", riskLevel: "medium" },
      { key: "password.requireSpecial", labelKey: "settingsClient.field.password.requireSpecial.label", type: "switch", riskLevel: "medium" },
    ],
  },
  {
    id: "runtime",
    icon: IconSliders,
    titleKey: "settingsClient.schema.section.runtime.title",
    descriptionKey: "settingsClient.schema.section.runtime.description",
    badgeKey: "settingsClient.schema.section.runtime.badge",
    defaultOpen: false,
    layout: "grid-2",
    noticeBannerKey: "settingsClient.schema.section.runtime.noticeBanner",
    saveMessageKey: "settingsClient.schema.section.runtime.saveMessage",
    fields: [
      shortNumber("runtime.commandExecutionTimeoutMs", "high"),
      shortNumber("runtime.commandOutputLimitBytes"),
      shortNumber("runtime.commandStaleRunningAfterMs", "high"),
      shortNumber("runtime.commandExecutionHeartbeatMs"),
      shortNumber("runtime.commandReconcileIntervalMs"),
      shortNumber("runtime.sftpSyncDirectoryTimeoutMs"),
      shortNumber("runtime.sshWsHeartbeatIntervalMs"),
      shortNumber("runtime.sshKeepaliveIntervalMs"),
      shortNumber("runtime.sshKeepaliveCountMax"),
      shortNumber("runtime.rdpIdleTimeoutSec", "high"),
      shortNumber("runtime.rdpMaxSessionSec", "high"),
      {
        key: "runtime.sshIdleTimeoutSec",
        labelKey: "settingsClient.field.sshIdleTimeout.label",
        type: "select",
        defaultValue: "0",
        helperTextKey: "settingsClient.field.sshIdleTimeout.helper",
        options: [
          { value: "0", labelKey: "settingsClient.option.sshIdle.0" },
          { value: "300", labelKey: "settingsClient.option.sshIdle.300" },
          { value: "600", labelKey: "settingsClient.option.sshIdle.600" },
          { value: "1800", labelKey: "settingsClient.option.sshIdle.1800" },
          { value: "3600", labelKey: "settingsClient.option.sshIdle.3600" },
          { value: "7200", labelKey: "settingsClient.option.sshIdle.7200" },
        ],
        validate: (value) => {
          if (value === "0") return null;
          const parsed = Number(value);
          if (!Number.isFinite(parsed)) return { key: "settingsClient.validate.sshIdle.notNumber" };
          const seconds = Math.trunc(parsed);
          if (seconds < 60 || seconds > 7200) return { key: "settingsClient.validate.sshIdle.outOfRange" };
          return null;
        },
        riskLevel: "high",
      },
      {
        key: "rdp.webpImages",
        labelKey: "settingsClient.field.rdp.webpImages.label",
        type: "switch",
        defaultValue: "",
        helperTextKey: "settingsClient.field.rdp.webpImages.helper",
        riskLevel: "low",
      },
      shortNumber("runtime.operationTaskListLimit"),
      shortNumber("runtime.aiProviderListLimit"),
      shortNumber("runtime.aiConversationListLimit"),
    ],
  },
];
