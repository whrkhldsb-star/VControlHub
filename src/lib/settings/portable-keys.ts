import { isInternalSettingKey } from "./internal-keys";
import { isValidSettingKey, VALID_SETTING_KEYS, type SettingKey } from "./schema";

/**
 * The settings a configuration export carries and an import may write: the public registry and nothing else.
 * Other components keep private state in the same table, so a row's existence never makes it portable.
 */
export const PORTABLE_SETTING_KEYS: readonly SettingKey[] = VALID_SETTING_KEYS.filter((key) => !isInternalSettingKey(key));

export function isPortableSettingKey(key: string): key is SettingKey {
  return isValidSettingKey(key) && !isInternalSettingKey(key);
}
