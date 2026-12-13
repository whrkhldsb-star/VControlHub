import { createLogger } from "@/lib/logging";
import { boundedKey, type AccountLockoutState, type FailureCounter, type RateLimitStore } from "./store-contract";

const logger = createLogger("rate-limit-store");

// Redis client is loaded dynamically at runtime only when REDIS_URL is set.
// We type the client as a minimal structural interface (rather than the full
// `redis` package types) so this module remains compatible with redis being
// an optional peer dep — it can be absent at build time.
interface RedisExecResult {
  // `multi().execAsPipeline()` returns an array; element type is loose
  // because ZRANGE yields string[] while INCR yields number.
  [index: number]: unknown;
  length: number;
}
interface RedisClientLike {
  readonly isOpen: boolean;
  /** node-redis emits 'error' on connection loss/retry; attaching a listener
   * keeps those events from becoming uncaughtExceptions. */
  on(event: "error", listener: (error: unknown) => void): unknown;
  connect(): Promise<void>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  set(key: string, value: string, options?: { PX?: number; NX?: boolean }): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
  multi(): {
    zAdd(key: string, entry: { score: number; value: string }): unknown;
    zRemRangeByScore(key: string, min: number, max: number): unknown;
    zRemRangeByRank(key: string, start: number, stop: number): unknown;
    zRange(key: string, start: number, stop: number): unknown;
    pExpire(key: string, ms: number): unknown;
    execAsPipeline(): Promise<RedisExecResult>;
  };
}

// Existing deployments store JSON with a short TTL grace period. Check the
// embedded deadline and delete it in the same Redis operation as the read.
const READ_LOCKOUT = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local function readLockout(key)
  local raw = redis.call('GET', key)
  if not raw then return nil end
  local ok, state = pcall(cjson.decode, raw)
  if not ok or type(state) ~= 'table' or type(state.failCount) ~= 'number'
    or type(state.lastFailureAt) ~= 'number'
    or (state.lockedUntil ~= cjson.null and type(state.lockedUntil) ~= 'number') then
    return nil
  end
  if state.lockedUntil ~= cjson.null and state.lockedUntil <= now then
    redis.call('DEL', key)
    return nil
  end
  return state, raw
end
`;

const GET_LOCKOUT = READ_LOCKOUT + `
local _, raw = readLockout(KEYS[1])
return raw or false
`;

// Each account has at most limit tickets. A failure replaces only its own
// reservation. A late settlement can never remove a newer verifier's ticket.
const CHALLENGE_WINDOW = READ_LOCKOUT + `
local window, limit, ticket = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3]
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if ARGV[4] == 'reserve' then
  local state = readLockout(KEYS[2])
  if (state and state.lockedUntil ~= cjson.null and state.lockedUntil > now) or redis.call('ZCARD', KEYS[1]) >= limit then return 0 end
  redis.call('ZADD', KEYS[1], now + window, ticket)
  redis.call('PEXPIRE', KEYS[1], window)
  return 1
end
if redis.call('ZREM', KEYS[1], ticket) == 0 or ARGV[4] == 'release' then return 0 end
redis.call('ZADD', KEYS[1], now + window, 'failed:' .. ticket)
redis.call('PEXPIRE', KEYS[1], window)
local failures = 0
for _, id in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  if string.sub(id, 1, 7) == 'failed:' then failures = failures + 1 end
end
if failures < limit then return 0 end
local state = {failCount = failures, lastFailureAt = now, lockedUntil = now + window}
redis.call('SET', KEYS[2], cjson.encode(state), 'PX', window)
return 1
`;

const RECORD_FAILURES = READ_LOCKOUT + `
local lockoutMs, retentionMs = tonumber(ARGV[1]), tonumber(ARGV[2])
local result = {}
for i, key in ipairs(KEYS) do
  local state = readLockout(key)
  if not state or (state.lockedUntil == cjson.null and now - state.lastFailureAt >= retentionMs) then
    state = {failCount = 0, lockedUntil = cjson.null}
  end
  state.failCount = state.failCount + 1
  state.lastFailureAt = now
  if state.lockedUntil == cjson.null and state.failCount >= tonumber(ARGV[i + 2]) then
    state.lockedUntil = now + lockoutMs
  end
  local ttl = state.lockedUntil == cjson.null and retentionMs or state.lockedUntil - now
  result[i] = cjson.encode(state)
  redis.call('SET', key, result[i], 'PX', ttl)
end
return result
`;

export class RedisRateLimitStore implements RateLimitStore {
  private prefix = "rl:";
  private _client: RedisClientLike | null = null;
  private _connecting: Promise<RedisClientLike> | null = null;

  constructor(private _url: string) {}

  private async getClient(): Promise<RedisClientLike> {
    if (this._client && this._client.isOpen) return this._client;
    // Share one in-flight connect: without this, concurrent first calls
    // (e.g. a burst of login attempts) would each construct and connect
    // their own client, leaking the losing sockets.
    if (!this._connecting) {
      this._connecting = this.connect().finally(() => {
        this._connecting = null;
      });
    }
    return this._connecting;
  }

  private async connect(): Promise<RedisClientLike> {
    // Dynamic require — redis is an optional peer dependency
    let redisModule;
    try {
      redisModule = await import("redis");
    } catch {
      throw new Error("redis package is not installed. Run: npm install redis");
    }
    const client = (
      redisModule as unknown as {
        createClient: (opts: { url: string }) => RedisClientLike;
      }
    ).createClient({ url: this._url }) as RedisClientLike;
    // An EventEmitter 'error' with no listener throws. A Redis outage must
    // degrade rate limiting, not crash the web/worker process.
    client.on("error", (error: unknown) => {
      logger.warn("Redis rate-limit client error", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    try {
      await client.connect();
    } catch (error) {
      // A half-initialized client must not be remembered: every later call
      // would see isOpen === false and construct yet another client, leaking
      // sockets for the duration of a Redis outage.
      this._client = null;
      throw error;
    }
    this._client = client;
    return this._client;
  }

  async addAndGetWindow(
    key: string,
    timestamp: number,
    windowMs: number,
    keepNewest?: number,
  ): Promise<number[]> {
    const client = await this.getClient();
    const k = `${this.prefix}ts:${key}`;
    const pipeline = client.multi();
    pipeline.zAdd(k, {
      score: timestamp,
      value: `${timestamp}:${crypto.randomUUID()}`,
    });
    pipeline.zRemRangeByScore(k, 0, timestamp - windowMs);
    let rangeIndex = 2;
    if (keepNewest !== undefined && keepNewest >= 1) {
      // Everything below the newest `keepNewest` members: nothing when there are no more than that.
      pipeline.zRemRangeByRank(k, 0, -(keepNewest + 1));
      rangeIndex = 3;
    }
    pipeline.zRange(k, 0, -1);
    pipeline.pExpire(k, windowMs);
    const results = await pipeline.execAsPipeline();
    const members: string[] = Array.isArray(results[rangeIndex])
      ? (results[rangeIndex] as string[])
      : [];
    return members
      .map((member) => Number(member.split(":", 1)[0]))
      .filter(Number.isFinite);
  }

  private async challengeTicket(key: string, ticket: string, windowMs: number, limit: number, operation: string) {
    const client = await this.getClient();
    return (await client.eval(CHALLENGE_WINDOW, {
      keys: [`${this.prefix}challenge:${key}`, `${this.prefix}lockout:${key}`],
      arguments: [String(windowMs), String(limit), ticket, operation],
    })) === 1;
  }

  reserveChallenge(key: string, ticket: string, windowMs: number, limit: number) {
    return this.challengeTicket(key, ticket, windowMs, limit, "reserve");
  }

  settleChallenge(key: string, ticket: string, failed: boolean, windowMs: number, limit: number) {
    return this.challengeTicket(key, ticket, windowMs, limit, failed ? "fail" : "release");
  }

  async getLockout(key: string): Promise<AccountLockoutState | null> {
    const client = await this.getClient();
    const raw = await client.eval(GET_LOCKOUT, { keys: [`${this.prefix}lockout:${key}`], arguments: [] });
    return typeof raw === "string" ? JSON.parse(raw) : null;
  }

  async setLockout(
    key: string,
    state: AccountLockoutState,
    ttlMs: number,
  ): Promise<void> {
    const client = await this.getClient();
    await client.set(`${this.prefix}lockout:${key}`, JSON.stringify(state), {
      PX: Math.max(1, ttlMs),
    });
  }

  async recordFailures(counters: FailureCounter[], lockoutMs: number, retentionMs: number): Promise<AccountLockoutState[]> {
    const client = await this.getClient();
    const rows = await client.eval(RECORD_FAILURES, {
      keys: counters.map(({ key }) => `${this.prefix}lockout:${key}`),
      arguments: [String(lockoutMs), String(retentionMs), ...counters.map(({ maxFailures }) => String(maxFailures))],
    }) as string[];
    return rows.map(row => JSON.parse(row));
  }

  async deleteLockouts(keys: string[]): Promise<void> {
    const client = await this.getClient();
    await client.del(keys.flatMap(key => [`${this.prefix}lockout:${key}`, `${this.prefix}challenge:${key}`]));
  }

  async claimReplayNonce(key: string, ttlMs: number): Promise<boolean> {
    const client = await this.getClient();
    const res = await client.set(`${this.prefix}nonce:${boundedKey(key)}`, "1", {
      PX: Math.max(1, ttlMs),
      NX: true,
    });
    return res === "OK" || res === true;
  }
}
