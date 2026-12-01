/**
 * Centralised environment-variable layer (TR-035).
 *
 * Every `process.env.X` read in non-startup code should go through this
 * module. Goals:
 *   1. Single source of truth for variable names — rename = touch one file.
 *   2. Typed access (numbers, booleans parsed once with sane errors).
 *   3. Per-namespace grouping (`config.auth.*`, `config.ssh.*`, …) so call
 *      sites read like prose.
 *   4. Lazy evaluation — values are computed on first access so tests can
 *      mutate `process.env` before importing consumers.
 *
 * Allowed direct `process.env` reads (kept by design):
 *   - `lib/config/env.ts` itself (this file).
 *   - `prisma/seed.ts` (one-shot startup script).
 *   - `instrumentation.ts` (Next.js bootstrap hook).
 *   - Test files that intentionally simulate env (look for `__tests__`).
 *
 * Adding a new variable:
 *   1. Add a getter under the right namespace below.
 *   2. Document the variable in `.env.example`.
 *   3. Replace `process.env.X` call sites with `config.<ns>.<name>`.
 */

import { resolveDatabaseConnectionString } from "@/lib/db/connection-string";

// ── Helpers ──────────────────────────────────────────────────────

function readString(name: string, fallback?: string): string {
	const raw = process.env[name];
	if (raw === undefined || raw === "") {
		if (fallback !== undefined) return fallback;
		throw new Error(`Missing required env var: ${name}`);
	}
	return raw;
}

function readOptionalString(name: string): string | undefined {
	const raw = process.env[name];
	return raw === undefined || raw === "" ? undefined : raw;
}

/** `https://DOMAIN` for a bare hostname; anything else (a URL, a path) is not guessed at. */
function domainBaseUrl(): string | undefined {
	const domain = readOptionalString("DOMAIN")?.trim();
	return domain && /^[A-Za-z0-9.-]+(:\d+)?$/.test(domain) ? `https://${domain}` : undefined;
}

function readInt(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n)) {
		throw new Error(`Invalid integer for env ${name}: "${raw}"`);
	}
	return n;
}

/** Float env with fallback on missing/empty/NaN (used for sample rates). */
function readFloat(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) ? n : fallback;
}

function readBool(name: string, fallback: boolean): boolean {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const lc = raw.toLowerCase();
	if (lc === "true" || lc === "1" || lc === "yes") return true;
	if (lc === "false" || lc === "0" || lc === "no") return false;
	throw new Error(`Invalid boolean for env ${name}: "${raw}"`);
}

function readList(name: string, fallback: string[] = []): string[] {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

// ── Namespaced configuration ─────────────────────────────────────

export const config = {
	/** Runtime metadata. */
	get nodeEnv(): "development" | "production" | "test" {
		const raw = process.env.NODE_ENV;
		if (raw === "production" || raw === "test") return raw;
		return "development";
	},
	get isProduction(): boolean { return this.nodeEnv === "production"; },
	get isDevelopment(): boolean { return this.nodeEnv === "development"; },
	get isTest(): boolean { return this.nodeEnv === "test"; },

	/** Database. */
	db: {
		get url(): string {
			const resolved = resolveDatabaseConnectionString(readOptionalString("DATABASE_URL"));
			if (!resolved) throw new Error("Missing required env var: DATABASE_URL");
			return resolved;
		},
		get poolSize(): number { return readInt("DB_POOL_SIZE", 10); },
		get poolIdleTimeoutMs(): number { return readInt("DB_POOL_IDLE_TIMEOUT_MS", 30_000); },
		/** Upper bound on the pg pool size, including legacy connection_limit URL overrides. */
		get connectionLimit(): number { return readInt("DB_CONNECTION_LIMIT", 10); },
	},

	/** Redis (optional — tests / dev may not have it). */
	redis: {
		get url(): string | undefined { return readOptionalString("REDIS_URL"); },
	},

	/** Authentication & sessions. */
	auth: {
		get secret(): string {
			// Fallback chain: AUTH_SECRET → AUTH_SESSION_SECRET → NEXTAUTH_SECRET.
			return (
				readOptionalString("AUTH_SECRET") ??
				readOptionalString("AUTH_SESSION_SECRET") ??
				readString("NEXTAUTH_SECRET")
			);
		},
		get sessionTtlSeconds(): number { return readInt("AUTH_SESSION_TTL_SECONDS", 7 * 24 * 60 * 60); },
		get rememberSessionTtlSeconds(): number {
			return readInt("AUTH_REMEMBER_SESSION_TTL_SECONDS", 30 * 24 * 60 * 60);
		},
		get sessionCookieName(): string | undefined { return readOptionalString("AUTH_SESSION_COOKIE_NAME"); },
		get sessionAudience(): string | undefined { return readOptionalString("AUTH_SESSION_AUDIENCE"); },
		get sessionIssuer(): string | undefined { return readOptionalString("AUTH_SESSION_ISSUER"); },
		/**
		 * Strict AUTH_SESSION_SECRET accessor — returns undefined when unset.
		 * Callers handle the dev-fallback / production-error semantics. This
		 * keeps the read centralised without baking policy into the config
		 * layer (which would force tests to assert production-only behaviour).
		 */
		get sessionSecret(): string | undefined { return readOptionalString("AUTH_SESSION_SECRET"); },
		/**
		 * The AUTH_SECRET that storage / direct-access gateways use to sign
		 * share-link redirects. Falls back through AUTH_SECRET → NEXTAUTH_SECRET
		 * when the deployment doesn't override STORAGE_DIRECT_ACCESS_SECRET.
		 */
		get storageGatewaySecret(): string | undefined {
			return (
				readOptionalString("STORAGE_DIRECT_ACCESS_SECRET") ??
				readOptionalString("AUTH_SECRET") ??
				readOptionalString("NEXTAUTH_SECRET")
			);
		},
		get adminInitialPassword(): string | undefined { return readOptionalString("ADMIN_INITIAL_PASSWORD"); },
	},

	/** Field-level encryption (passwords, secrets, etc.). */
	crypto: {
		get encryptionKey(): string { return readString("ENCRYPTION_KEY"); },
		/** Optional — crypto bootstrap may generate when unset in dev. */
		get encryptionKeyOptional(): string | undefined { return readOptionalString("ENCRYPTION_KEY"); },
	},

	/** Command execution worker / runtime. */
	command: {
		// Timeout, output limit, heartbeat, reconcile interval and stale-after are runtime settings: their
		// environment names and the defaults in effect are in RUNTIME_SETTING_DEFINITIONS (runtime-settings/service).
		// Five getters here read the same names with other defaults (60 s, 1 MiB, 5 s, 30 s, 5 min) and were
		// read by nothing.
		get demoFallback(): boolean { return readBool("COMMAND_DEMO_FALLBACK", false); },
		get startWorkerInNext(): boolean { return readBool("VCONTROLHUB_START_COMMAND_WORKER_IN_NEXT", false); },
	},

	/** SSH / WebSocket proxy. */
	ssh: {
		get keepaliveIntervalMs(): number { return readInt("SSH_KEEPALIVE_INTERVAL_MS", 15_000); },
		get keepaliveCountMax(): number { return readInt("SSH_KEEPALIVE_COUNT_MAX", 4); },
		get wsHost(): string { return readString("SSH_WS_HOST", "127.0.0.1"); },
		get wsPort(): number { return readInt("SSH_WS_PORT", 3001); },
		get wsAllowedOrigins(): string[] { return readList("SSH_WS_ALLOWED_ORIGINS"); },
		get wsHeartbeatIntervalMs(): number { return readInt("SSH_WS_HEARTBEAT_INTERVAL_MS", 30_000); },
		get wsMaxConnections(): number { return readInt("SSH_WS_MAX_CONNECTIONS", 50); },
		/** Close an interactive terminal after this long with no input AND no output (0 disables). */
		get wsIdleTimeoutMs(): number { return readInt("SSH_WS_IDLE_TIMEOUT_MS", 30 * 60_000); },
		/**
		 * How long a terminal whose browser connection dropped keeps its remote
		 * shell for a reconnect (0 disables detached sessions). The browser opts
		 * in per terminal; see ssh-ws-proxy.ts.
		 */
		get wsDetachTtlMs(): number { return readInt("SSH_WS_DETACH_TTL_MS", 10 * 60_000); },
		/**
		 * The one canonical SSH_WS_SECRET: trimmed, and undefined when blank. The web tier signs handshakes and
		 * forwarded-peer proofs with it and the gateway verifies them with it, so a stray space or newline in an
		 * env file must not make the two sides hold different keys.
		 */
		get wsSecret(): string | undefined { return readOptionalString("SSH_WS_SECRET")?.trim() || undefined; },
		/** OPEN-1: When true, reject SSH connections to servers without a pinned hostKeySha256. */
		get enforceHostKeyPin(): boolean { return readBool("SSH_ENFORCE_HOST_KEY_PIN", false); },
		get poolIdleTimeoutMs(): number { return readInt("SSH_POOL_IDLE_TIMEOUT_MS", 10 * 60_000); },
		get failureBackoffMs(): number { return readInt("SSH_FAILURE_BACKOFF_MS", 30_000); },
	},

	/** Storage / direct-access gateway. */
	storage: {
		get directAccessSecret(): string | undefined { return readOptionalString("STORAGE_DIRECT_ACCESS_SECRET"); },
		get backupDir(): string | undefined { return readOptionalString("BACKUP_DIR"); },
		get imageUploadDir(): string | undefined { return readOptionalString("IMAGE_UPLOAD_DIR"); },
		/** Local storage root for hub-side paths (VPS backup cache, etc.). */
		get root(): string | undefined { return readOptionalString("VCH_STORAGE_ROOT"); },
		/**
		 * Largest file a chunked storage upload may carry (default 2 GiB).
		 * Chunks stream to disk and are assembled by streaming, so this bounds
		 * disk use, not memory; uploads also need free space on the upload temp
		 * directory (see assertUploadDiskHeadroom).
		 */
		get uploadMaxBytes(): number {
			return Math.min(Math.max(readInt("STORAGE_UPLOAD_MAX_BYTES", 2 * 1024 ** 3), 1024 ** 2), 1024 ** 4);
		},
	},

	/** Media (image-bed thumbnails, transcodes). */
	media: {
		get uploadTmpDir(): string | undefined { return readOptionalString("MEDIA_UPLOAD_TMP_DIR"); },
		get thumbCacheDir(): string | undefined { return readOptionalString("MEDIA_THUMB_CACHE_DIR"); },
	},

	/** History-table retention (src/lib/data-retention/log-retention.ts). */
	retention: {
		/**
		 * LOG_RETENTION_DAYS overrides every history table's default retention
		 * (30–180 days by table); 0 disables pruning. Unset = per-table defaults.
		 */
		get logRetentionDays(): number | null {
			const raw = readOptionalString("LOG_RETENTION_DAYS");
			if (raw === undefined) return null;
			const days = Number(raw);
			return Number.isSafeInteger(days) && days >= 0 ? days : null;
		},
	},

	/** Audit log lifecycle. audit_logs is the fastest-growing table in the
	 * schema (one row per login, command, file operation) and had no retention
	 * path — without a bound it eventually dominates the shared instance. */
	audit: {
		/** Rows older than this many days are pruned by the job maintenance
		 * worker. 0 disables pruning entirely (compliance setups that archive
		 * externally and want everything retained). */
		get retentionDays(): number { return readInt("AUDIT_RETENTION_DAYS", 365); },
		/** Per-sweep delete cap so a very large backlog cannot monopolise the
		 * table for minutes on the first run after enabling retention. */
		get pruneBatchSize(): number { return readInt("AUDIT_PRUNE_BATCH_SIZE", 5_000); },
	},

	/** App identity / hosting. */
	app: {
		get appDir(): string | undefined { return readOptionalString("APP_DIR"); },
		get appSlug(): string { return readString("APP_SLUG", "vcontrolhub"); },
		get hostname(): string | undefined { return readOptionalString("HOSTNAME"); },
		get nextHost(): string | undefined { return readOptionalString("NEXT_HOST"); },
		get port(): number { return readInt("PORT", 3000); },
		/**
		 * Public site URL (server-side): NEXT_PUBLIC_APP_URL, then APP_BASE_URL,
		 * then https://DOMAIN — the hostname install.sh serves through Caddy,
		 * and the only one the installers record. Agents poll this address.
		 */
		get baseUrl(): string | undefined {
			return readOptionalString("NEXT_PUBLIC_APP_URL") ?? readOptionalString("APP_BASE_URL") ?? domainBaseUrl();
		},
		get demoMode(): boolean { return readBool("DEMO_MODE", false); },
		get publicDemoMode(): boolean { return readBool("NEXT_PUBLIC_DEMO_MODE", false); },
		get publicQuickServiceHost(): string | undefined { return readOptionalString("NEXT_PUBLIC_QUICK_SERVICE_PUBLIC_HOST"); },
	},

	/** Client-IP trust for rate-limit buckets and audit IPs. */
	http: {
		/**
		 * Number of trusted reverse proxies in front of the app that append to
		 * X-Forwarded-For. 0 = trust no forwarded header (app directly exposed);
		 * 1 = the shipped Caddy reverse_proxy deployment. The client IP is read
		 * `hops` entries from the RIGHT of the chain, because every proxy
		 * appends — the leftmost entry is whatever the client sent.
		 */
		get trustedProxyHops(): number {
			const hops = readInt("TRUSTED_PROXY_HOPS", 1);
			return Math.max(0, Math.min(hops, 8));
		},
		/**
		 * Trust `cf-connecting-ip`. Only enable when the app really sits behind
		 * Cloudflare; otherwise the header is client-controlled and gives every
		 * attacker a fresh rate-limit bucket.
		 */
		get trustCloudflareHeader(): boolean { return readBool("TRUST_CLOUDFLARE_IP_HEADER", false); },
	},

	/**
	 * Backup command limits. A platform backup (database dump plus files) was cut off after 30 minutes and a VPS
	 * backup's remote command after 10, so large instances failed every time. The sweeps that mark a RUNNING
	 * backup record as abandoned wait for the limit plus the steps that follow it.
	 */
	backup: {
		/** Platform backup and restore commands (deploy scripts), in minutes: 10–1440, default 120. */
		get commandTimeoutMs(): number {
			return Math.max(10, Math.min(readInt("BACKUP_COMMAND_TIMEOUT_MINUTES", 120), 1440)) * 60_000;
		},
		/** The remote archive command of a VPS backup, in minutes: 5–1440, default 60. */
		get vpsCommandTimeoutMs(): number {
			return Math.max(5, Math.min(readInt("VPS_BACKUP_COMMAND_TIMEOUT_MINUTES", 60), 1440)) * 60_000;
		},
		/** A RUNNING platform backup record untouched this long is abandoned: the command limit plus verification. */
		get staleRunningAfterMs(): number { return this.commandTimeoutMs + 15 * 60_000; },
		/** A RUNNING VPS backup record untouched this long is abandoned: the command limit plus download and upload. */
		get vpsStaleRunningAfterMs(): number { return this.vpsCommandTimeoutMs + 35 * 60_000; },
	},

	/** AI providers. */
	ai: {
		/**
		 * Hosts an AI provider may use although they are on a private network or this machine (a local Ollama or
		 * LM Studio), as a comma-separated list of host names or addresses, matched exactly. Provider addresses
		 * must otherwise resolve to public addresses (SSRF protection); link-local and cloud metadata addresses
		 * stay refused even when listed.
		 */
		get privateProviderHosts(): string[] {
			return readList("AI_PROVIDER_PRIVATE_HOSTS").map((host) => host.toLowerCase().replace(/^\[|\]$/g, ""));
		},
	},

	/**
	 * Health overview collection. One collection = one TCP probe + one SSH
	 * session per managed server, so it is the single most expensive read in
	 * the app and must not run per dashboard poll / per open tab.
	 */
	health: {
		/**
		 * How long a collected overview is reused before a new sweep starts.
		 * Concurrent pollers inside this window share one collection instead of
		 * each fanning out over the whole fleet. 0 = dedupe concurrent calls
		 * only, no reuse (previous behaviour).
		 */
		get overviewCacheTtlMs(): number {
			return Math.max(0, readInt("HEALTH_OVERVIEW_CACHE_TTL_MS", 15_000));
		},
	},

	/** Worker poll intervals (command execution, download execution). */
	worker: {
		get commandExecutionIntervalMs(): number { return readInt("COMMAND_EXECUTION_INTERVAL_MS", 2_000); },
		get downloadExecutionIntervalMs(): number { return readInt("DOWNLOAD_EXECUTION_INTERVAL_MS", 5_000); },
		get playbookRunIntervalMs(): number { return readInt("PLAYBOOK_RUN_INTERVAL_MS", 2_000); },
		get disabled(): boolean { return readBool("VCONTROLHUB_WORKERS_DISABLED", false); },
	},

	/**
	 * Deployment-level network / direct-gateway defaults (TR-002 R3).
	 *
	 * `directBindAddress` is the listen address used by the Direct Gateway
	 * `vcontrolhub-direct.service` on remote nodes. The default of
	 * `127.0.0.1` is safe (loopback only). Setting it to `0.0.0.0` (or `::`)
	 * means the gateway port is reachable from outside the node — at that
	 * point a UI risk banner must be raised: HMAC signatures prevent
	 * tampering but do NOT encrypt transport, so the only acceptable
	 * exposures are TLS reverse proxy (Caddy) or VPN/firewall whitelists.
	 *
	 * This env is read by the service layer to compute the risk level
	 * surfaced in the `/servers` overview details; the actual systemd
	 * unit on the remote node reads the same `DIRECT_BIND` variable, so
	 * the banner reflects the real on-node config (single source of truth).
	 */

	/** File version history (local revisions). */
	fileVersion: {
		get dir(): string | undefined { return readOptionalString("FILE_VERSION_DIR"); },
		get maxBytes(): number { return readInt("FILE_VERSION_MAX_BYTES", 50 * 1024 * 1024); },
		get keep(): number { return readInt("FILE_VERSION_KEEP", 20); },
	},

	/** Sentry / APM (optional). */
	sentry: {
		get dsn(): string | undefined { return readOptionalString("SENTRY_DSN"); },
		get release(): string | undefined {
			return readOptionalString("SENTRY_RELEASE") ?? readOptionalString("npm_package_version");
		},
		get tracesSampleRate(): number { return readFloat("SENTRY_TRACES_SAMPLE_RATE", 0.1); },
	},

	deployment: {
		get directBindAddress(): string { return readString("DIRECT_BIND", "127.0.0.1"); },
		get directPort(): number { return readInt("DIRECT_PORT", 31888); },
	},

	/** Cost / cloud billing adapters. */
	cost: {
		get cloudBillingMock(): boolean { return readBool("VCONTROLHUB_CLOUD_BILLING_MOCK", false); },
	},

	/** Test harness flags (vitest sets VITEST=true). */
	test: {
		get isVitest(): boolean { return readBool("VITEST", false) || process.env.VITEST === "true"; },
	},

	/**
	 * Durable job concurrency (TR-001 T13b).
	 *
	 * All three caps default to 0 (= unlimited) so existing deployments
	 * keep working without any env change. Enabled caps serialize budget checks
	 * and claims with a PostgreSQL transaction advisory lock. Saturated owners
	 * are filtered before candidate selection. Waiting work gains one priority
	 * point per aging interval; equal scores favor less-active teams/owners.
	 */
	job: {
		get maxConcurrentGlobal(): number { return readInt("JOB_MAX_CONCURRENT_GLOBAL", 0); },
		get maxConcurrentPerUser(): number { return readInt("JOB_MAX_CONCURRENT_PER_USER", 0); },
		get maxConcurrentPerNode(): number { return readInt("JOB_MAX_CONCURRENT_PER_NODE", 0); },
		get defaultMaxAttempts(): number { return readInt("JOB_DEFAULT_MAX_ATTEMPTS", 3); },
		get priorityAgingSeconds(): number { return readInt("JOB_PRIORITY_AGING_SECONDS", 60); },
	},
};

