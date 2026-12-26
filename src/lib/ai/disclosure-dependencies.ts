export type DisclosureCapability = "read" | "connect";

/** A server named by an unbound tool error, with the grant its disclosure needs. */
export type DisclosedServerDependency = { id: string; teamId: string | null; capability: DisclosureCapability };

export type ListingBody = [kind: "task" | "template", owner: string | null];

/* ── Disclosure dependencies of model context ───────────────────────── */

export type DisclosureDependencies = {
  /** Hosted actions whose stored output, errors or proposal were in the model's context. */
  actions: string[];
  /** Servers named by unbound tool errors (inventory or remote-probe facts). */
  servers: DisclosedServerDependency[];
  /** Knowledge bases whose excerpts were in the model's context. */
  knowledgeBases: string[];
  /** Listing results replayed through their public-field projection (never their masked command/output fields). */
  projectedListings?: string[];
  /** Protected fields actually retained in a re-projected listing (another row in the same listing may be blank). */
  listingBodies?: ListingBody[];
  /** The sources could not be recorded (legacy history, or too many): it depends on everything before it. */
  unbounded?: boolean;
};

/** More sources than this and a reply is recorded as depending on everything before it. */
export const MAX_RECORDED_DISCLOSURE_SOURCES = 2_000;

export function emptyDisclosureDependencies(): DisclosureDependencies {
  return { actions: [], servers: [], knowledgeBases: [] };
}

export function hasDisclosureDependencies(deps: DisclosureDependencies): boolean {
  return Boolean(deps.unbounded || deps.listingBodies?.length) || deps.actions.length > 0 || deps.servers.length > 0 || deps.knowledgeBases.length > 0;
}

export function mergeDisclosureDependencies(...list: Array<DisclosureDependencies | null | undefined>): DisclosureDependencies {
  const actions = new Set<string>();
  const full = new Set<string>();
  const servers = new Map<string, DisclosedServerDependency>();
  const knowledgeBases = new Set<string>();
  const bodies = new Map<string, ListingBody>();
  let unbounded = false;
  for (const deps of list) {
    if (!deps) continue;
    unbounded ||= Boolean(deps.unbounded);
    const projected = new Set(deps.projectedListings);
    for (const id of deps.actions) { actions.add(id); if (!projected.has(id)) full.add(id); }
    for (const server of deps.servers) {
      const key = JSON.stringify([server.id, server.teamId]);
      const known = servers.get(key);
      // Connect is the stricter requirement: keep it once any source needed it.
      if (!known || (known.capability === "read" && server.capability === "connect")) servers.set(key, server);
    }
    for (const id of deps.knowledgeBases) knowledgeBases.add(id);
    for (const body of deps.listingBodies ?? []) bodies.set(JSON.stringify(body), body);
  }
  const merged: DisclosureDependencies = { actions: [...actions], servers: [...servers.values()], knowledgeBases: [...knowledgeBases] };
  const projected = merged.actions.filter(id => !full.has(id));
  if (projected.length) merged.projectedListings = projected;
  if (bodies.size) merged.listingBodies = [...bodies.values()];
  // The known sources stay listed next to the flag: a live re-check still verifies each of them.
  return unbounded ? { ...merged, unbounded: true } : merged;
}

const ENVELOPE_KEY = "disclosure";

export function encodeAssistantDisclosure(deps: DisclosureDependencies): string {
  if (deps.unbounded || deps.actions.length + deps.servers.length + deps.knowledgeBases.length + (deps.listingBodies?.length ?? 0) > MAX_RECORDED_DISCLOSURE_SOURCES) {
    return JSON.stringify({ [ENVELOPE_KEY]: { v: 1, u: true } });
  }
  return JSON.stringify({
    [ENVELOPE_KEY]: {
      v: 1,
      a: deps.actions,
      s: deps.servers.map((server) => [server.id, server.teamId, server.capability]),
      k: deps.knowledgeBases,
      ...(deps.projectedListings?.length && { p: deps.projectedListings }),
      ...(deps.projectedListings?.length || deps.listingBodies?.length ? { b: deps.listingBodies ?? [] } : {}),
    },
  });
}

/** The recorded dependencies of an assistant reply, or null for a legacy reply that recorded none. */
export function decodeAssistantDisclosure(raw: string | null | undefined): DisclosureDependencies | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const envelope = (parsed as Record<string, unknown>)[ENVELOPE_KEY];
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  const record = envelope as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (record.u === true) return { ...emptyDisclosureDependencies(), unbounded: true };
  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0) ? value as string[] : null;
  const actions = strings(record.a);
  const knowledgeBases = strings(record.k);
  if (!actions || !knowledgeBases || !Array.isArray(record.s)) return { ...emptyDisclosureDependencies(), unbounded: true };
  const servers: DisclosedServerDependency[] = [];
  for (const entry of record.s) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !(entry[1] === null || typeof entry[1] === "string") ||
        (entry[2] !== "read" && entry[2] !== "connect")) {
      return { ...emptyDisclosureDependencies(), unbounded: true };
    }
    servers.push({ id: entry[0], teamId: entry[1], capability: entry[2] });
  }
  const projected = record.p === undefined ? [] : strings(record.p);
  if (!projected || projected.some(id => !actions.includes(id))) return { ...emptyDisclosureDependencies(), unbounded: true };
  const bodies = record.b ?? (projected.length ? null : []);
  if (!Array.isArray(bodies) || bodies.some(body => !Array.isArray(body) || body.length !== 2 ||
      (body[0] !== "template" && body[0] !== "task") || !(body[1] === null || typeof body[1] === "string"))) {
    return { ...emptyDisclosureDependencies(), unbounded: true };
  }
  return { actions, servers, knowledgeBases, ...(projected.length && { projectedListings: projected }), ...(bodies.length && { listingBodies: bodies as ListingBody[] }) };
}
