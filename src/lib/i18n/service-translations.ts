/** Translation resources used by workers, SSH services, and backend modules. */
import { zh as aiChatApiZh, en as aiChatApiEn } from "./dictionaries/ai-chat-api";
import { zh as apiCommonZh, en as apiCommonEn } from "./dictionaries/api-common";
import { zh as commonZh, en as commonEn } from "./dictionaries/common";
import { zh as backendServicesZh, en as backendServicesEn } from "./dictionaries/backend-services";
import { zh as downloadsApiZh, en as downloadsApiEn } from "./dictionaries/downloads-api";
import { zh as downloadsPageZh, en as downloadsPageEn } from "./dictionaries/downloads-page";
import { zh as openApiSpecZh, en as openApiSpecEn } from "./dictionaries/openapi-spec";
import { zh as serversDetectOsApiZh, en as serversDetectOsApiEn } from "./dictionaries/servers-detect-os-api";
import { zh as serversFileProxyApiZh, en as serversFileProxyApiEn } from "./dictionaries/servers-file-proxy-api";
import { zh as serversReloadApiZh, en as serversReloadApiEn } from "./dictionaries/servers-reload-api";
import { zh as shareTokenApiZh, en as shareTokenApiEn } from "./dictionaries/share-token-api";
import { zh as vpsBackupApiZh, en as vpsBackupApiEn } from "./dictionaries/vps-backup-api";
import { zh as apiCopyZh, en as apiCopyEn } from "./dictionaries/api-copy";
import { zh as filesZh, en as filesEn } from "./dictionaries/files-page";
import { zh as sharesZh, en as sharesEn } from "./dictionaries/shares";
import { zh as storageZh, en as storageEn } from "./dictionaries/storage-page";
import { zh as auditZh, en as auditEn } from "./dictionaries/audit";
import { zh as operationTasksZh, en as operationTasksEn } from "./dictionaries/operation-tasks";
// Hardening-copy dictionaries — one per backend area so parallel work on
// separate domains never edits the same file.
import { zh as storageHardeningZh, en as storageHardeningEn } from "./dictionaries/storage-hardening-api";
import { zh as sshHardeningZh, en as sshHardeningEn } from "./dictionaries/ssh-hardening-api";
import { zh as opsHardeningZh, en as opsHardeningEn } from "./dictionaries/ops-hardening-api";
import { zh as mcpApiZh, en as mcpApiEn } from "./dictionaries/mcp-api";
import { zh as publicStatusApiZh, en as publicStatusApiEn } from "./dictionaries/public-status-api";
import { zh as storedSentencesZh, en as storedSentencesEn } from "./dictionaries/stored-sentences";
import { zh as settingsPageZh, en as settingsPageEn } from "./dictionaries/settings-page";
import { zh as alertRulesPageZh, en as alertRulesPageEn } from "./dictionaries/alert-rules-page";
import { zh as vpsStatusPageZh, en as vpsStatusPageEn } from "./dictionaries/vps-status-page";
import { type Locale } from "./core";
import { currentCopyLocale } from "./api-copy";
import { makeT } from "./make-t";

const fileActionCopy = (files: Record<string, string>, storage: Record<string, string>, shares: Record<string, string>) => Object.fromEntries([
  ...Object.entries(files).filter(([key]) => key.startsWith("filesPage.move.") ||
    key === "filesPage.syncJobs.previewChanged" || key === "filesPage.syncJobs.lossStopped"),
  ...Object.entries(storage).filter(([key]) => key.startsWith("storagePage.action.")),
  ...Object.entries(shares).filter(([key]) => key === "sharesPage.purge.changed"),
]);
// The task centre's failure summary names a job by its type, as the page's badges do, and its search knows a task by the words on the page.
const taskCopy = (operationTasks: Record<string, string>, common: Record<string, string>) => Object.fromEntries([
  ...Object.entries(operationTasks).filter(([key]) => /^operationTasks\.job(Type|Title)\./.test(key)),
  ...Object.entries(common).filter(([key]) => /^common\.(requestTitle\.|(database|file|full)Backup$)/.test(key)),
]);
// A refused setting is named as the settings page labels it, and an offsite field's problem as the form says it.
const settingsFieldCopy = (settings: Record<string, string>) => Object.fromEntries(
  Object.entries(settings).filter(([key]) => /^settingsClient\.(field\..+\.label|schema\.section\..+\.title)$/.test(key) || key.startsWith("settingsClient.validate.offsite.")),
);
const auditChainTargetCopy = (audit: Record<string, string>) => Object.fromEntries(
  Object.entries(audit).filter(([key]) => key.startsWith("audit.chain.target.")),
);
// An alert message writes a value with its unit as the rule's card does, and why a host does not answer as the node status page does.
const alertMessageCopy = (alertRules: Record<string, string>, vpsStatus: Record<string, string>) => Object.fromEntries([
  ...Object.entries(alertRules).filter(([key]) => key.startsWith("alertRulesPage.value.")),
  ...Object.entries(vpsStatus).filter(([key]) => key.startsWith("vpsStatusPage.error.reason.") || key === "vpsStatusPage.error.unknownReason"),
]);

const zh: Record<string, string> = {
  ...fileActionCopy(filesZh, storageZh, sharesZh),
  ...taskCopy(operationTasksZh, commonZh),
  ...auditChainTargetCopy(auditZh),
  ...alertMessageCopy(alertRulesPageZh, vpsStatusPageZh),
  ...settingsFieldCopy(settingsPageZh),
  ...aiChatApiZh, ...apiCommonZh, ...backendServicesZh, ...downloadsApiZh,
  ...downloadsPageZh, ...openApiSpecZh, ...serversDetectOsApiZh,
  ...serversFileProxyApiZh, ...serversReloadApiZh, ...shareTokenApiZh,
  ...vpsBackupApiZh,
  ...storageHardeningZh, ...sshHardeningZh, ...opsHardeningZh, ...publicStatusApiZh, ...storedSentencesZh,
  ...mcpApiZh, ...apiCopyZh,
};

const en: Record<string, string> = {
  ...fileActionCopy(filesEn, storageEn, sharesEn),
  ...taskCopy(operationTasksEn, commonEn),
  ...auditChainTargetCopy(auditEn),
  ...alertMessageCopy(alertRulesPageEn, vpsStatusPageEn),
  ...settingsFieldCopy(settingsPageEn),
  ...aiChatApiEn, ...apiCommonEn, ...backendServicesEn, ...downloadsApiEn,
  ...downloadsPageEn, ...openApiSpecEn, ...serversDetectOsApiEn,
  ...serversFileProxyApiEn, ...serversReloadApiEn, ...shareTokenApiEn,
  ...vpsBackupApiEn,
  ...storageHardeningEn, ...sshHardeningEn, ...opsHardeningEn, ...publicStatusApiEn, ...storedSentencesEn,
  ...mcpApiEn, ...apiCopyEn,
};

export const serviceTranslations: Record<Locale, Record<string, string>> = { zh, en };

/** Every job type that has a name of its own. */
export const NAMED_JOB_TYPES = Object.keys(operationTasksEn).flatMap((key) => key.startsWith("operationTasks.jobType.") ? [key.replace("operationTasks.jobType.", "")] : []);

const translate = makeT(serviceTranslations);

/**
 * Backend copy. Inside an API request (withApiRoute) the default locale is the
 * request's, so a ValidationError thrown deep in a service reaches an English
 * UI in English. The worker and the terminal gateway have no request: they
 * speak the platform's default language (background-locale.ts), and "zh"
 * until that is known. An explicit locale argument always wins.
 */
export const t: typeof translate = (key, localeOrVars, maybeVars) =>
  typeof localeOrVars === "string"
    ? translate(key, localeOrVars, maybeVars)
    : translate(key, currentCopyLocale() ?? "zh", localeOrVars ?? maybeVars);

export type { Locale } from "./core";
