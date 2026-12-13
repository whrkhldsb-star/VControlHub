import { boundedKey, rateLimitNamespace, type AccountLockoutState, type FailureCounter, type RateLimitStore } from "./store-contract";

// The number of keys is bounded too, so unauthenticated traffic cannot grow the maps without limit
// between cleanup passes.
const MEMORY_STORE_MAX_KEYS = 50_000;
/** A full namespace drops expired buckets before evicting a live one, at most this often. */
const MEMORY_STORE_SWEEP_INTERVAL_MS = 1_000;

type WindowBucket = { entries: number[]; windowMs: number };

export class MemoryRateLimitStore implements RateLimitStore {
  private timestamps = new Map<string, Map<string, WindowBucket>>();
  private lastSweepAt = new Map<string, number>();
  private lockouts = new Map<
    string,
    { state: AccountLockoutState; expiresAt: number }
  >();
  private lastLockoutSweepAt = 0;
  private challenges = new Map<string, Map<string, number>>();
  private replayNonces = new Map<string, number>();
  private nextReplaySweepAt = 0;

  constructor() {
    // Periodic cleanup — unref'd so the timer never keeps a process (tests,
    // one-shot CLI scripts) alive solely for rate-limit housekeeping.
    const timer = setInterval(() => this.cleanup(), 5 * 60 * 1000);
    timer.unref?.();
  }

  private namespaceMap(key: string): { name: string; map: Map<string, WindowBucket> } {
    const name = rateLimitNamespace(key);
    let map = this.timestamps.get(name);
    if (!map) {
      map = new Map();
      this.timestamps.set(name, map);
    }
    return { name, map };
  }

  /** Make room for `incomingKey`: expired buckets go first, a live one only when none has expired. */
  private makeRoom(name: string, map: Map<string, WindowBucket>, incomingKey: string, now: number) {
    if (map.has(incomingKey) || map.size < MEMORY_STORE_MAX_KEYS) return;
    if (now - (this.lastSweepAt.get(name) ?? 0) >= MEMORY_STORE_SWEEP_INTERVAL_MS) {
      this.lastSweepAt.set(name, now);
      for (const [key, bucket] of map) {
        if (!bucket.entries.some((t) => now - t < bucket.windowMs)) map.delete(key);
      }
      if (map.size < MEMORY_STORE_MAX_KEYS) return;
    }
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }

  async addAndGetWindow(
    key: string,
    timestamp: number,
    windowMs: number,
    keepNewest?: number,
  ): Promise<number[]> {
    key = boundedKey(key);
    const { name, map } = this.namespaceMap(key);
    let entries = map.get(key)?.entries ?? [];
    const cutoff = timestamp - windowMs;
    entries = entries.filter((t) => t > cutoff);
    entries.push(timestamp);
    if (keepNewest !== undefined && keepNewest >= 1 && entries.length > keepNewest) {
      entries = entries.slice(-keepNewest);
    }
    this.makeRoom(name, map, key, timestamp);
    map.set(key, { entries, windowMs });
    return entries;
  }

  private liveTickets(key: string, now: number) {
    const tickets = this.challenges.get(key);
    if (tickets) {
      for (const [id, deadline] of tickets) if (deadline <= now) tickets.delete(id);
      if (!tickets.size) this.challenges.delete(key);
    }
    return tickets;
  }

  async reserveChallenge(key: string, ticket: string, windowMs: number, limit: number) {
    const bounded = boundedKey(key);
    const now = Date.now();
    if (this.readLockout(bounded, now)?.lockedUntil) return false;
    const tickets = this.liveTickets(bounded, now) ?? new Map<string, number>();
    if (tickets.size >= limit) return false;
    if (!tickets.size && this.challenges.size >= MEMORY_STORE_MAX_KEYS) {
      // Evict expired challenge buckets first, then oldest entry, so a username
      // spray cannot fill the in-memory table and lock out every real account.
      for (const existing of this.challenges.keys()) {
        this.liveTickets(existing, now);
      }
      if (this.challenges.size >= MEMORY_STORE_MAX_KEYS) {
        const oldest = this.challenges.keys().next().value;
        if (oldest !== undefined) this.challenges.delete(oldest);
      }
    }
    tickets.set(ticket, now + windowMs);
    this.challenges.set(bounded, tickets);
    return true;
  }

  async settleChallenge(key: string, ticket: string, failed: boolean, windowMs: number, limit: number) {
    const bounded = boundedKey(key);
    const now = Date.now();
    const tickets = this.liveTickets(bounded, now);
    if (!tickets?.delete(ticket)) return false;
    if (failed) tickets.set("failed:" + ticket, now + windowMs);
    if (!tickets.size) this.challenges.delete(bounded);
    const failures = [...tickets.keys()].filter(id => id.startsWith("failed:")).length;
    if (failures < limit) return false;
    this.writeLockout(bounded, { failCount: failures, lastFailureAt: now, lockedUntil: now + windowMs }, now + windowMs, now);
    return true;
  }

  private readLockout(key: string, now: number): AccountLockoutState | null {
    const row = this.lockouts.get(key);
    if (!row) return null;
    if (row.expiresAt <= now || (row.state.lockedUntil !== null && row.state.lockedUntil <= now)) {
      this.lockouts.delete(key);
      return null;
    }
    return row.state;
  }

  private writeLockout(key: string, state: AccountLockoutState, expiresAt: number, now: number) {
    if (!this.lockouts.has(key) && this.lockouts.size >= MEMORY_STORE_MAX_KEYS) {
      // Expired lockouts make room first, so a burst of failures cannot push out a live lock.
      if (now - this.lastLockoutSweepAt >= MEMORY_STORE_SWEEP_INTERVAL_MS) {
        this.lastLockoutSweepAt = now;
        for (const [existing, row] of this.lockouts) {
          if (row.expiresAt <= now) this.lockouts.delete(existing);
        }
      }
      if (this.lockouts.size >= MEMORY_STORE_MAX_KEYS) {
        const oldest = this.lockouts.keys().next().value;
        if (oldest !== undefined) this.lockouts.delete(oldest);
      }
    }
    this.lockouts.set(key, { state: { ...state }, expiresAt });
  }

  async getLockout(key: string): Promise<AccountLockoutState | null> {
    const state = this.readLockout(boundedKey(key), Date.now());
    return state && { ...state };
  }

  async setLockout(key: string, state: AccountLockoutState, ttlMs: number): Promise<void> {
    const now = Date.now();
    this.writeLockout(boundedKey(key), state, now + Math.max(1, ttlMs), now);
  }

  async recordFailures(counters: FailureCounter[], lockoutMs: number, retentionMs: number) {
    const now = Date.now();
    return counters.map(({ key, maxFailures }) => {
      const bounded = boundedKey(key);
      const previous = this.readLockout(bounded, now);
      const failCount = previous && (previous.lockedUntil !== null || now - previous.lastFailureAt < retentionMs)
        ? previous.failCount + 1 : 1;
      const lockedUntil = previous?.lockedUntil ?? (failCount >= maxFailures ? now + lockoutMs : null);
      const state = { failCount, lockedUntil, lastFailureAt: now };
      this.writeLockout(bounded, state, lockedUntil ?? now + retentionMs, now);
      return state;
    });
  }

  async deleteLockouts(keys: string[]): Promise<void> {
    for (const key of keys) {
      const bounded = boundedKey(key);
      this.lockouts.delete(bounded);
      this.challenges.delete(bounded);
    }
  }

  async claimReplayNonce(key: string, ttlMs: number): Promise<boolean> {
    const bounded = boundedKey(key);
    const now = Date.now();
    const existingExpiry = this.replayNonces.get(bounded);
    if (existingExpiry !== undefined && existingExpiry > now) return false;
    if (existingExpiry === undefined && this.replayNonces.size >= MEMORY_STORE_MAX_KEYS) {
      if (now < this.nextReplaySweepAt) return false;
      let earliest = Infinity;
      for (const [existing, expiresAt] of this.replayNonces) {
        if (expiresAt <= now) this.replayNonces.delete(existing);
        else earliest = Math.min(earliest, expiresAt);
      }
      if (this.replayNonces.size >= MEMORY_STORE_MAX_KEYS) {
        this.nextReplaySweepAt = earliest;
        return false;
      }
    }
    this.replayNonces.set(bounded, now + Math.max(1, ttlMs));
    return true;
  }

  private cleanup() {
    const now = Date.now();
    for (const [key, expiresAt] of this.replayNonces) {
      if (expiresAt <= now) this.replayNonces.delete(key);
    }
    for (const key of this.challenges.keys()) this.liveTickets(key, now);
    for (const [name, map] of this.timestamps) {
      for (const [key, state] of map) {
        const recent = state.entries.filter((t) => now - t < state.windowMs);
        if (recent.length === 0) {
          map.delete(key);
        } else {
          map.set(key, { ...state, entries: recent });
        }
      }
      if (map.size === 0) {
        this.timestamps.delete(name);
        this.lastSweepAt.delete(name);
      }
    }
    for (const [key, row] of this.lockouts) {
      if (row.expiresAt <= now) this.lockouts.delete(key);
    }
  }
}
