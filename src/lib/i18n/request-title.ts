import type { TFn } from "./core";

/**
 * A request the platform files on someone's behalf is titled with a label and a name they chose, and stored that way
 * ("Deployment: <template>", see `commandRequestTitle`). Shown, the label is in the reader's language.
 */
const LABELS: ReadonlyArray<readonly [prefix: string, key: string]> = [
	["Deployment: ", "common.requestTitle.deployment"],
	["Scheduled task: ", "common.requestTitle.schedule"],
];

export function localizeRequestTitle(title: string, t: TFn): string {
	const label = LABELS.find(([prefix]) => title.startsWith(prefix));
	return label ? t(label[1], { name: title.slice(label[0].length) }) : title;
}
