/**
 * What each listed domain of src/lib shows to the others: only these modules may be imported from outside of it.
 * They are the ones in use. A module joins the list when another domain needs it for good, and leaves it with its last
 * caller. A domain that is not listed yet shows all of its modules: list it once they are few enough to read here.
 */
const SURFACES: Record<string, readonly string[]> = {
  "agent-install": ["service-templates"],
  aria2: ["service"],
  "data-retention": ["log-retention"],
  "deploy-export": ["service"],
  deployment: ["service", "command-keys", "status"],
  downloads: [
    "index", "service", "cancel", "client", "control", "create", "destinations", "execution-worker", "outcome-error", "reconcile", "relay-cleanup",
    "transfer-manifest",
  ],
  health: ["service", "alert-worker", "capacity-service", "sampling-worker", "service-metrics"],
  itsm: ["service", "inbound-user", "outbound-worker", "outbox", "schema", "service-outbound", "types"],
  logging: ["index"],
  markdown: ["render-markdown"],
  mcp: ["endpoint"],
  media: ["service", "scan-job", "thumbnail-cache"],
  offsite: ["index"],
  "operation-task": ["service", "dto", "recent-failures", "retention-worker"],
  operations: ["access", "inputs", "tool-groups", "server-inventory", "confirmation"],
  rdp: ["service", "status", "sticky-modifiers", "tickets", "touch-gestures", "view-transform", "windows-account", "windows-account-types", "ws"],
  "scheduled-task": ["service", "describe-cron", "task-list", "visibility", "worker"],
  search: ["service"],
  "server-services": ["index", "availability", "commands", "types", "watch-types", "watch-worker"],
  "share-link": ["service", "child-path", "download", "download-access", "download-accounting", "download-ticket", "policy", "preview"],
  storage: ["index", "agent", "client", "sftp-workers", "staging-paths"],
  sync: [
    "bidirectional", "cancel", "endpoint-failure", "path-schema", "report", "schedule", "serialize-job", "service-crud", "service-runtime",
    "sync-schedule-worker", "target-auth",
  ],
  system: [
    "config-format", "config-schema", "export-serialization", "export-service", "export-step-up", "import-actor", "import-failure", "import-issue-text",
    "import-service", "platform-admin",
  ],
  "system-health": ["report", "service"],
  webdav: ["auth", "handler", "public-origin", "request-rewrite"],
};

const moduleFile = (domain: string, name: string) => `src/lib/${domain}/${name}.ts`;

/** Only these resolved modules may be imported from outside each listed domain. */
export const DOMAIN_PUBLIC_ENTRIES: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(SURFACES).map(([domain, names]) => [domain, names.map((name) => moduleFile(domain, name))]),
);

export const PUBLIC_ENTRY_PATHS: ReadonlySet<string> = new Set([...DOMAIN_PUBLIC_ENTRIES.values()].flat());
