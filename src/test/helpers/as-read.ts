import type { Locale } from "@/lib/i18n/core";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";

/** Background work throws and stores a failure by code. This one fails with the words its reader gets. */
export async function asRead<T>(operation: Promise<T>, locale: Locale = "zh"): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    throw new Error(localizeStoredSentence(error instanceof Error ? error.message : String(error), locale), { cause: error });
  }
}
