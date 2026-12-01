/** A deleted server clears the FK, but not the identity recorded in the card. */
function recordedPrimaryId(params: Record<string, unknown>) {
  const snapshot = params.serverSnapshot;
  if (snapshot && typeof snapshot === "object" && "id" in snapshot && typeof snapshot.id === "string") return snapshot.id;
  return typeof params.serverId === "string" ? params.serverId : null;
}

/** Legacy cards have only their original serverId. Never join to today's inventory for history. */
export function withHostedServerSnapshot<T extends { params: string; serverId: string | null }>(action: T) {
  let server: { id: string; name: string; host: string } | null = null;
  try {
    const snapshot = JSON.parse(action.params).serverSnapshot;
    if (snapshot && snapshot.id === action.serverId && typeof snapshot.name === "string" && typeof snapshot.host === "string") {
      server = { id: snapshot.id, name: snapshot.name, host: snapshot.host };
    }
  } catch { /* Legacy or malformed params. */ }
  return { ...action, server };
}

/** Collect all server IDs referenced by an action (primary serverId, multi-target params, and server inventory results). */
export function collectHostedActionServerIds(action: { serverId: string | null; params: string; result?: string | null }): string[] {
  const ids = new Set<string>();
  if (action.serverId) ids.add(action.serverId);
  try {
    const parsed: unknown = JSON.parse(action.params);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const primary = recordedPrimaryId(record);
      if (primary) ids.add(primary);
      if (Array.isArray(record.serverIds)) {
        for (const id of record.serverIds) {
          if (typeof id === "string" && id) ids.add(id);
        }
      }
      if (Array.isArray(record.serverSnapshots)) {
        for (const snap of record.serverSnapshots) {
          if (snap && typeof snap === "object" && typeof (snap as Record<string, unknown>).id === "string") {
            ids.add((snap as Record<string, unknown>).id as string);
          }
        }
      }
    }
  } catch { /* ignore malformed params */ }
  if (action.result) {
    try {
      const parsedResult: unknown = JSON.parse(action.result);
      if (parsedResult && typeof parsedResult === "object" && !Array.isArray(parsedResult)) {
        const resRecord = parsedResult as Record<string, unknown>;
        const dataRecord =
          resRecord.data && typeof resRecord.data === "object" && !Array.isArray(resRecord.data)
            ? (resRecord.data as Record<string, unknown>)
            : null;
        for (const list of [resRecord.servers, dataRecord?.servers]) {
          if (Array.isArray(list)) {
            for (const entry of list) {
              if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).id === "string") {
                const sid = (entry as Record<string, unknown>).id as string;
                if (sid) ids.add(sid);
              }
            }
          }
        }
        if (Array.isArray(resRecord.targets)) {
          for (const entry of resRecord.targets) {
            if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).serverId === "string") {
              const sid = (entry as Record<string, unknown>).serverId as string;
              if (sid) ids.add(sid);
            }
          }
        }
      }
    } catch { /* ignore malformed result */ }
  }
  return [...ids];
}

/**
 * Redact stored server-scoped fields (`configPreview`, `content`, `expectedBeforeSha256`,
 * `serverSnapshot`, and out-of-scope entries in `serverSnapshots` / `serverIds`) whenever
 * the viewer no longer has `server:read` access to the referenced server(s).
 */
export function sanitizeHostedActionForVisibleServers<T extends { params: string; serverId: string | null }>(
  action: T,
  visibleServerIds: ReadonlySet<string>,
) {
  let primaryVisible = !action.serverId || visibleServerIds.has(action.serverId);
  let sanitizedParams = action.params;
  try {
    const parsed: unknown = JSON.parse(action.params);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const next: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
      const primary = recordedPrimaryId(next);
      if (primary && !visibleServerIds.has(primary)) primaryVisible = false;
      let changed = false;
      if (!primaryVisible) {
        for (const key of ["configPreview", "content", "expectedBeforeSha256", "serverSnapshot"]) {
          if (key in next) {
            delete next[key];
            changed = true;
          }
        }
      }
      if (Array.isArray(next.serverSnapshots)) {
        const filtered = next.serverSnapshots.filter(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof (entry as Record<string, unknown>).id === "string" &&
            visibleServerIds.has((entry as Record<string, unknown>).id as string),
        );
        if (filtered.length !== next.serverSnapshots.length) {
          next.serverSnapshots = filtered;
          changed = true;
        }
      }
      if (Array.isArray(next.serverIds)) {
        const filtered = next.serverIds.filter(
          (id): id is string => typeof id === "string" && visibleServerIds.has(id),
        );
        if (filtered.length !== next.serverIds.length) {
          next.serverIds = filtered;
          changed = true;
        }
      }
      if (changed) {
        sanitizedParams = JSON.stringify(next);
      }
    }
  } catch { if (!primaryVisible) sanitizedParams = "{}"; }

  const sanitizedAction = sanitizedParams === action.params ? action : { ...action, params: sanitizedParams };
  const withSnap = withHostedServerSnapshot(sanitizedAction);
  return primaryVisible ? withSnap : { ...withSnap, server: null };
}
