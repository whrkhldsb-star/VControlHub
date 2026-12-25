/**
 * The servers a rule watches: the ones it names, or every one when it names none, without those it leaves out. A
 * machine that is meant to be busy is left out of the processor rule for all the others.
 */
export type RuleTargets = { serverIds: readonly string[]; excludedServerIds: readonly string[] };

export function ruleWatches(rule: RuleTargets, serverId: string): boolean {
  return (rule.serverIds.length === 0 || rule.serverIds.includes(serverId)) && !rule.excludedServerIds.includes(serverId);
}

/** Every server the rule may watch, as a query's condition on `servers.id`; undefined when it watches all. */
export function ruleServerIdFilter(rule: RuleTargets): { in?: string[]; notIn?: string[] } | undefined {
  if (rule.serverIds.length === 0 && rule.excludedServerIds.length === 0) return undefined;
  return {
    ...(rule.serverIds.length ? { in: [...rule.serverIds] } : {}),
    ...(rule.excludedServerIds.length ? { notIn: [...rule.excludedServerIds] } : {}),
  };
}
