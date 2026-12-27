/**
 * The servers a rule watches: the ones it names, or every one when it names none, without those it leaves out. A
 * machine that is meant to be busy is left out of the processor rule for all the others.
 */
export type RuleTargets = { serverIds: readonly string[]; excludedServerIds: readonly string[] };

export function ruleWatches(rule: RuleTargets, serverId: string): boolean {
  return (rule.serverIds.length === 0 || rule.serverIds.includes(serverId)) && !rule.excludedServerIds.includes(serverId);
}

/** Union of the rules of one owner, as a condition on servers.id. No condition means all servers. */
export function combinedServerIdFilter(rules: readonly RuleTargets[]) {
  const named = new Set<string>();
  let omitted: Set<string> | undefined;
  for (const rule of rules) {
    const excluded = new Set(rule.excludedServerIds);
    if (rule.serverIds.length) {
      for (const id of rule.serverIds) if (!excluded.has(id)) named.add(id);
    } else {
      // A server is left out only if every fleet-wide rule leaves it out and no other rule names it.
      omitted = omitted ? omitted.intersection(excluded) : excluded;
      if (!omitted.size) return undefined;
    }
  }
  if (!omitted) return { in: [...named] };
  const notIn = [...omitted].filter(id => !named.has(id));
  return notIn.length ? { notIn } : undefined;
}

/** Build once per snapshot. Explicit targets keep snapshot order and run at most once, even for imported lists. */
export function indexRuleTargets<T>(rows: T[], idOf: (row: T) => string, includeByDefault?: (row: T) => boolean) {
  const positions = new Map(rows.map((row, index) => [idOf(row), index]));
  const defaults = includeByDefault ? rows.filter(includeByDefault) : rows;
  return (rule: RuleTargets) => {
    const excluded = new Set(rule.excludedServerIds);
    if (!rule.serverIds.length) return excluded.size ? defaults.filter(row => !excluded.has(idOf(row))) : defaults;
    const indices: number[] = [];
    for (const id of new Set(rule.serverIds)) {
      const index = positions.get(id);
      if (index !== undefined && !excluded.has(id)) indices.push(index);
    }
    return indices.sort((a, b) => a - b).map(index => rows[index]!);
  };
}
