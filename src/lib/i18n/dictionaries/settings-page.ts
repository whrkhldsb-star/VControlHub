import { zh as zhEntries } from "./settings-page-zh";
import { en as enEntries } from "./settings-page-en";
import { zh as runtimeZh, en as runtimeEn } from "./settings-page-runtime";

export const zh: Record<string, string> = {
	...zhEntries,
	...runtimeZh,
};

export const en: Record<string, string> = {
	...enEntries,
	...runtimeEn,
};
