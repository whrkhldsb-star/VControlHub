type Fields = Record<string, unknown>;
type Card = { serverId: string | null; params: string; result?: string | null; targetServerIds?: string[]; serverIds?: string[]; servers?: unknown[] };

function record(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

/** A stored JSON object, or an empty one when it is missing, damaged or not an object: a damaged row never blocks its reader. */
export function storedRecord(raw: string | null | undefined): Fields {
  if (!raw) return {};
  try { return record(JSON.parse(raw)); } catch { return {}; }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && !!id) : [];
}

/** These bind the internal review; none is a user-facing approval detail. */
export function publicHostedParams(params: Fields): Fields {
  const { readScope: _scope, templateBodySource: _template, targetEndpointFingerprints: _endpoints, reviewedCommand: _command,
    definitionSha256: _definition, riskInputsSha256: _risk, ...visible } = params;
  return visible;
}

/**
 * A card shows the server snapshot it recorded, never today's inventory.
 * compat(remove by 2027-06-30): cards proposed before 2026-11-21 recorded no snapshot and show no server.
 */
export function withHostedServerSnapshot<T extends Card>(action: T) {
  const { id, name, host } = record(storedRecord(action.params).serverSnapshot);
  const server = typeof id === "string" && id === action.serverId && typeof name === "string" && typeof host === "string"
    ? { id, name, host } : null;
  return { ...action, server };
}

/** Inventory, automation and playbook cards record targets in different places, including after FK deletion. */
export function collectHostedActionServerIds(action: Card): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => { if (typeof value === "string" && value) ids.add(value); };
  const params = storedRecord(action.params);
  const result = storedRecord(action.result);
  for (const fields of [record(action), params, result, record(result.data)]) {
    add(fields.serverId);
    add(record(fields.serverSnapshot).id);
    add(record(fields.latest).serverId);
    add(record(fields.latestSample).serverId);
    for (const key of ["serverIds", "targetServerIds", "contributingServerIds"]) strings(fields[key]).forEach(add);
    for (const key of ["servers", "serverSnapshots", "targets"]) {
      const entries = fields[key];
      if (Array.isArray(entries)) entries.forEach(entry => add(record(entry)[key === "targets" ? "serverId" : "id"]));
    }
  }
  return [...ids];
}

/**
 * A fleet average is visible only with every server it averaged, never from its newest sample alone.
 * compat(remove by 2027-06-30): averages recorded before 2026-12-01 do not list those servers and fail closed.
 */
export function visibleTrafficSummary(raw: string | null | undefined, visible: ReadonlySet<string>, actionType?: string) {
  const result = storedRecord(raw);
  const data = result.data !== undefined ? record(result.data) : result;
  if (actionType !== "query_traffic" && !["contributingServerIds", "averageRxBps", "averageTxBps", "latestSample"].some(key => key in data)) return true;
  return Array.isArray(data.contributingServerIds) && data.contributingServerIds.every(id => typeof id === "string" && visible.has(id)) &&
    [data.latest, data.latestSample].every(sample => {
      const { serverId } = record(sample);
      return serverId == null || (typeof serverId === "string" && visible.has(serverId));
    });
}

/** Free-form params (commands, names, config previews) cannot be split safely across a partially visible proposal. */
export function sanitizeHostedActionForVisibleServers<T extends Card>(
  action: T, visible: ReadonlySet<string>, allowParams = true,
) {
  const params = storedRecord(action.params);
  const primaryVisible = allowParams && [action.serverId, params.serverId, record(params.serverSnapshot).id]
    .every(id => !id || (typeof id === "string" && visible.has(id)));
  const idsVisible = (value: unknown) => strings(value).filter(id => visible.has(id));
  const snapshotsVisible = (value: unknown[]) => value.filter(entry => {
    const { id } = record(entry);
    return typeof id === "string" && visible.has(id);
  });
  const allVisible = allowParams && collectHostedActionServerIds(action).every(id => visible.has(id));
  const safeParams: Fields = {};
  if (allowParams && !allVisible) {
    if (primaryVisible && action.serverId) {
      safeParams.serverId = action.serverId;
      safeParams.serverSnapshot = params.serverSnapshot;
    }
    for (const key of ["serverIds", "targetServerIds"]) if (Array.isArray(params[key])) safeParams[key] = idsVisible(params[key]);
    for (const key of ["serverSnapshots", "servers"]) if (Array.isArray(params[key])) safeParams[key] = snapshotsVisible(params[key]);
  }
  return withHostedServerSnapshot({ ...action,
    serverId: primaryVisible ? action.serverId : null,
    ...(action.targetServerIds && { targetServerIds: allowParams ? idsVisible(action.targetServerIds) : [] }),
    ...(action.serverIds && { serverIds: allowParams ? idsVisible(action.serverIds) : [] }),
    ...(action.servers && { servers: allowParams ? snapshotsVisible(action.servers) : [] }),
    params: JSON.stringify(allVisible ? publicHostedParams(params) : safeParams),
  });
}
