import { MASKED_VALUE } from "./field-predicates";
import { OFFSITE_SETTING_KEYS, OffsiteConfigSchema, offsiteSettingKey, parseConfigFromMap, type OffsiteConfig, type OffsiteConfigUpdate } from "./offsite-schema";

// Storage also exposes these operations alongside its validators. Resolve the
// settings service only when a caller actually needs persistence.
/** With both keys opened: an access key that does not open is refused, naming its setting (see openSettingSecret). */
export async function loadOffsiteConfig(): Promise<OffsiteConfig> {
  const { getSettings } = await import("./service");
  return parseConfigFromMap(await getSettings(OFFSITE_SETTING_KEYS));
}

export async function saveOffsiteConfig(update: OffsiteConfigUpdate, actorId: string | null = null): Promise<OffsiteConfig> {
  // A pair of empty credentials requests deletion. An empty or masked field
  // on its own is a form round-trip and must not overwrite a concurrent edit.
  const safeUpdate = { ...update };
  if (update.accessKeyId !== "" || update.secretAccessKey !== "") {
    for (const key of ["accessKeyId", "secretAccessKey"] as const) {
      const value = safeUpdate[key];
      if (value === undefined || value === "" || value === MASKED_VALUE) delete safeUpdate[key];
    }
  }
  const patch = OffsiteConfigSchema.partial().parse(safeUpdate);
  const entries = (Object.keys(patch) as Array<keyof OffsiteConfig>).flatMap((field) => patch[field] === undefined ? [] : [
    { key: offsiteSettingKey(field), value: String(patch[field]).trim() },
  ]);
  if (entries.length) {
    const { setManySettings } = await import("./service");
    await setManySettings(entries, actorId);
  }
  return loadOffsiteConfig();
}
