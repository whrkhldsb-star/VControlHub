/**
 * Rate limit storage abstraction layer.
 * Defaults to in-memory Map storage (single instance).
 * Automatically switches to Redis when REDIS_URL is configured (multi-instance).
 */
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { MemoryRateLimitStore } from "./memory-store";
import { RedisRateLimitStore } from "./redis-store";
import type { RateLimitStore } from "./store-contract";

export { rateLimitNamespace, type AccountLockoutState, type RateLimitStore } from "./store-contract";

const logger = createLogger("rate-limit-store");

let _instance: RateLimitStore | null = null;

export function getRateLimitStore(): RateLimitStore {
  if (_instance) return _instance;

  const redisUrl = config.redis.url;
  if (redisUrl) {
    logger.info("Using Redis backend", {
      url: redisUrl.replace(/\/\/.*@/, "//***@"),
    });
    _instance = new RedisRateLimitStore(redisUrl);
  } else {
    logger.info("Using in-memory backend (single-instance mode)");
    _instance = new MemoryRateLimitStore();
  }

  return _instance;
}
