/**
 * Server-side cached setting loader & write-time helper for
 * `command.maskOutputAtRest`.
 *
 * - Default: `true` (mask secrets at rest before persisting stdout/stderr to
 *   `command_targets` and `server_agent_jobs`).
 * - Fail-closed: any DB read error or invalid stored value resolves to `true`.
 * - Short TTL (5 s) and generation-guarded invalidation on committed changes.
 * - Uses `maskSecretsOnly` (no truncation) so full command/deploy logs and
 *   structured trailers (`VCH_CONFIG_RESULT`) are preserved intact within the
 *   transport's own byte caps.
 */
import { prisma } from "@/lib/db";
import { registerSettingCacheInvalidator } from "@/lib/settings/cache-invalidation";
import { MASK_OUTPUT_AT_REST_SETTING_KEY } from "@/lib/settings/command-policy";
import { maskSecretsOnly } from "./output-masker";

const CACHE_TTL_MS = 5_000;

let cached: { value: boolean; loadedAt: number } | null = null;
let inflight: Promise<boolean> | null = null;
let generation = 0;

function parseMaskAtRestValue(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return true;
  if (raw === "false") return false;
  if (raw === "true") return true;
  // Invalid stored value fails closed -> masked.
  return true;
}

async function readMaskAtRestFromDb(): Promise<boolean> {
  const started = generation;
  const delegate = (
    prisma as unknown as {
      setting?: {
        findUnique?: (args: {
          where: { key: string };
          select: { value: true };
        }) => Promise<{ value: string } | null>;
      };
    }
  ).setting;

  if (!delegate?.findUnique) {
    return true;
  }

  try {
    const row = await delegate.findUnique({
      where: { key: MASK_OUTPUT_AT_REST_SETTING_KEY },
      select: { value: true },
    });
    const parsed = parseMaskAtRestValue(
      typeof row?.value === "string" ? row.value.trim() : undefined,
    );
    if (started === generation) {
      cached = { value: parsed, loadedAt: Date.now() };
    }
    return parsed;
  } catch {
    // Fail-closed on DB read errors.
    return true;
  }
}

export async function getMaskOutputAtRestSetting(options?: {
  fresh?: boolean;
}): Promise<boolean> {
  if (options?.fresh) {
    return readMaskAtRestFromDb();
  }
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
    return cached.value;
  }
  if (!inflight) {
    const started = generation;
    const promise = readMaskAtRestFromDb().finally(() => {
      if (inflight === promise) {
        inflight = null;
      }
    });
    if (started === generation) {
      inflight = promise;
    }
    return promise;
  }
  return inflight;
}

export function invalidateMaskOutputAtRestCache(): void {
  generation += 1;
  cached = null;
  inflight = null;
}

registerSettingCacheInvalidator([MASK_OUTPUT_AT_REST_SETTING_KEY], invalidateMaskOutputAtRestCache);

export async function maskOutputAtRestFor(input: {
  stdout?: string | null;
  stderr?: string | null;
}): Promise<{ stdout: string | null; stderr: string | null }> {
  const enabled = await getMaskOutputAtRestSetting();
  if (!enabled) {
    return {
      stdout: input.stdout ?? null,
      stderr: input.stderr ?? null,
    };
  }
  return {
    stdout: maskSecretsOnly(input.stdout),
    stderr: maskSecretsOnly(input.stderr),
  };
}
