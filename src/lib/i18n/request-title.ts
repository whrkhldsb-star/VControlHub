import type { TFn } from "./core";

/**
 * A request the platform files on someone's behalf is titled with a label and a name they chose, and stored that way
 * ("Deployment: <template>", see `commandRequestTitle`). Shown, the label is in the reader's language; a playbook's
 * step is stored under the playbook's id, which says nothing to a person.
 */
const LABELS: ReadonlyArray<readonly [prefix: string, key: string, whole?: RegExp]> = [
  ["Deployment: ", "common.requestTitle.deployment"],
  ["Rollback deployment: ", "common.requestTitle.rollback"],
  ["Scheduled task: ", "common.requestTitle.schedule"],
  ["Scheduled task retry: ", "common.requestTitle.scheduleRetry"],
  ["AI automation: ", "common.requestTitle.automation"],
  ["Playbook ", "common.requestTitle.playbookStep", /^Playbook [a-z0-9]{20,}: /],
  ["Restart service: ", "common.requestTitle.serviceRestart"],
  ["Start service: ", "common.requestTitle.serviceStart"],
  ["Stop service: ", "common.requestTitle.serviceStop"],
  ["Start service with the system: ", "common.requestTitle.serviceEnable"],
  ["Do not start service with the system: ", "common.requestTitle.serviceDisable"],
];

export function localizeRequestTitle(title: string, t: TFn): string {
  for (const [prefix, key, whole] of LABELS) {
    const length = whole ? whole.exec(title)?.[0].length : title.startsWith(prefix) ? prefix.length : undefined;
    if (length !== undefined) return t(key, { name: title.slice(length) });
  }
  return title;
}

/** How the titles begin whose label, in the reader's language, answers to `finds`. */
export function storedTitlePrefixes(t: TFn, finds: (label: string) => boolean): string[] {
  return LABELS.filter(([, key]) => finds(t(key, { name: "" }))).map(([prefix]) => prefix);
}
