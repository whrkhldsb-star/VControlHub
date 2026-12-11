type Grant = Record<string, unknown>;
type Resource = "server" | "storage";
type PermissionDraft = {
  userId: string;
  account?: unknown;
  storageAccess?: Grant[];
  serverAccess?: Grant[];
  storageAccessScopeIds?: string[];
  serverAccessScopeIds?: string[];
};
type PermissionPatch = PermissionDraft & { version: string };
type EditorView = {
  version: string;
  user: { id: string; storageAccess: Grant[]; serverAccess: Grant[] };
};

const fields = {
  server: ["serverId", "canRead", "canConnect", "canManage", "canFileRead", "canFileWrite", "canFileDelete"],
  storage: ["storageNodeId", "pathPrefix", "canRead", "canWrite", "canDelete", "quotaBytes", "maxFileBytes"],
} as const;

function grouped(rows: Grant[], resource: Resource) {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const id = String(row[fields[resource][0]]);
    const group = groups.get(id) ?? [];
    group.push(JSON.stringify(fields[resource].map(key => row[key])));
    groups.set(id, group);
  }
  return groups;
}

function changedResources(resource: Resource, before: Grant[], after: Grant[], scope: string[]) {
  const saved = grouped(before, resource);
  const draft = grouped(after, resource);
  const ids = new Set(scope);
  for (const id of ids) {
    if (JSON.stringify(saved.get(id)?.sort() ?? []) === JSON.stringify(draft.get(id)?.sort() ?? [])) ids.delete(id);
  }
  const rows = after.filter(row => ids.has(String(row[fields[resource][0]])))
    .map(row => Object.fromEntries(fields[resource].map(key => [key, row[key]])));
  return { ids: [...ids], rows };
}

export function permissionChanges(view: EditorView, body: PermissionDraft): PermissionPatch {
  const patch: PermissionPatch = { userId: body.userId, version: view.version, account: body.account };
  for (const resource of ["storage", "server"] as const) {
    const grants = `${resource}Access` as const;
    const scope = `${resource}AccessScopeIds` as const;
    if (!body[grants] || !body[scope]) continue;
    const changed = changedResources(resource, view.user[grants], body[grants], body[scope]);
    if (changed.ids.length) {
      patch[grants] = changed.rows;
      patch[scope] = changed.ids;
    }
  }
  return patch;
}
