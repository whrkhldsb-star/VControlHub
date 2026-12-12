import { prisma } from "@/lib/db";
import { RUNTIME_SETTING_DEFINITIONS, RUNTIME_SETTING_KEYS, type RuntimeSettingKey } from "./runtime-definitions";
import type { RuntimeSettingSummaryDto } from "./runtime-dto";
import {
  getRuntimeSettingFallback,
  hasEnvOverride,
  normalizeRuntimeSettingValue,
  resolveRuntimeSettingSummary,
  runtimeSettingNumberFrom,
} from "./runtime-values";

/**
 * The persisted number for a key, or null when no row exists or it is not a
 * number. Callers that cannot await (see ./runtime-cache) use it to tell "database
 * value" from "fall back to env/default at call time".
 */
export async function readPersistedRuntimeSettingNumber(key: RuntimeSettingKey): Promise<number | null> {
  try {
    return await readPersistedRuntimeSettingNumberStrict(key);
  } catch {
    return null;
  }
}

function persistedNumber(key: RuntimeSettingKey, value: string | undefined): number | null {
  return value === undefined || value === "" ? null : Number(normalizeRuntimeSettingValue(key, value));
}

/** Missing and empty rows use the fallback. Invalid data and read failures propagate. */
export async function readPersistedRuntimeSettingNumberStrict(key: RuntimeSettingKey): Promise<number | null> {
  const row = await prisma.setting.findUnique({ where: { key }, select: { value: true } });
  return row === null ? null : persistedNumber(key, row.value);
}

async function readRuntimeSettingValues(keys: readonly RuntimeSettingKey[]): Promise<Map<string, string>> {
  const rows = await prisma.setting.findMany({
    where: { key: { in: [...keys] } },
    select: { key: true, value: true },
  });
  return new Map(rows.map((row) => [row.key, row.value]));
}

/** Validate the entire snapshot before publishing any part of it to the cache. */
export async function readPersistedRuntimeSettingNumbersStrict(keys: readonly RuntimeSettingKey[]) {
  const values = await readRuntimeSettingValues(keys);
  return new Map(keys.map((key) => [key, persistedNumber(key, values.get(key))]));
}

export async function getRuntimeSettingSummaries(): Promise<RuntimeSettingSummaryDto[]> {
  const values = await readRuntimeSettingValues(RUNTIME_SETTING_KEYS);
  return RUNTIME_SETTING_KEYS.map((key) => resolveRuntimeSettingSummary(key, values.get(key)));
}

/** Destructive consumers may use the default only after a successful lookup. */
export async function getRuntimeSettingNumberStrict(key: RuntimeSettingKey): Promise<number> {
  return (await readPersistedRuntimeSettingNumberStrict(key)) ?? getRuntimeSettingFallback(key);
}

export async function getRuntimeSettingNumber(key: RuntimeSettingKey): Promise<number> {
  try {
    return await getRuntimeSettingNumberStrict(key);
  } catch {
    return getRuntimeSettingFallback(key);
  }
}

/** Batch read of N runtime settings, falling back per key when unavailable. */
export async function getRuntimeSettingNumbers(
  keys: readonly RuntimeSettingKey[],
): Promise<Record<RuntimeSettingKey, number>> {
  const resolved = {} as Record<RuntimeSettingKey, number>;
  let values: Map<string, string>;
  try {
    values = await readRuntimeSettingValues(keys);
  } catch {
    await Promise.all(
      keys.map(async (key) => {
        resolved[key] = await getRuntimeSettingNumber(key);
      }),
    );
    return resolved;
  }
  for (const key of keys) {
    resolved[key] = runtimeSettingNumberFrom(key, values.get(key));
  }
  return resolved;
}

export async function getCommandRuntimeConfig() {
  const values = await getRuntimeSettingNumbers([
    "runtime.commandExecutionTimeoutMs",
    "runtime.commandOutputLimitBytes",
    "runtime.commandStaleRunningAfterMs",
    "runtime.commandExecutionHeartbeatMs",
  ]);
  return {
    executionTimeoutMs: values["runtime.commandExecutionTimeoutMs"],
    outputLimitBytes: values["runtime.commandOutputLimitBytes"],
    staleRunningAfterMs: values["runtime.commandStaleRunningAfterMs"],
    executionHeartbeatMs: values["runtime.commandExecutionHeartbeatMs"],
  };
}

export async function getSftpSyncDirectoryTimeoutMs(): Promise<number> {
  return getRuntimeSettingNumber("runtime.sftpSyncDirectoryTimeoutMs");
}

export async function getSshTerminalRuntimeConfig() {
  const countKey = "runtime.sshKeepaliveCountMax";
  const [values, persistedCountMax] = await Promise.all([
    getRuntimeSettingNumbers([
      "runtime.sshWsHeartbeatIntervalMs",
      "runtime.sshKeepaliveIntervalMs",
      "runtime.sshIdleTimeoutSec",
    ]),
    // null for no row, an invalid row or a failed read.
    readPersistedRuntimeSettingNumber(countKey),
  ]);
  const wsHeartbeatIntervalMs = values["runtime.sshWsHeartbeatIntervalMs"];
  const sshIdleTimeoutSec = values["runtime.sshIdleTimeoutSec"];
  // Keepalive 走 runtime.sshKeepaliveIntervalMs / runtime.sshKeepaliveCountMax
  // 两个设置项 (缺省 30s)。countMax 的默认值 60 只是上限: 数据库值优先,
  // 其次是有效的 SSH_KEEPALIVE_COUNT_MAX 环境变量, 两者都没有时按空闲超时推导。
  const sshKeepaliveIntervalMs = values["runtime.sshKeepaliveIntervalMs"];
  const countDefinition = RUNTIME_SETTING_DEFINITIONS[countKey];
  const explicitCountMax = persistedCountMax
    ?? (hasEnvOverride(countDefinition.env, countDefinition.min) ? getRuntimeSettingFallback(countKey) : null);
  const SSH_KEEPALIVE_COUNT_MAX_CAP = countDefinition.max;
  const derivedCountMax = sshIdleTimeoutSec === 0
    ? SSH_KEEPALIVE_COUNT_MAX_CAP
    : Math.min(
        SSH_KEEPALIVE_COUNT_MAX_CAP,
        Math.max(1, Math.ceil(sshIdleTimeoutSec * 1000 / sshKeepaliveIntervalMs)),
      );
  const sshKeepaliveCountMax = Math.min(SSH_KEEPALIVE_COUNT_MAX_CAP, explicitCountMax ?? derivedCountMax);
  return {
    wsHeartbeatIntervalMs,
    sshKeepaliveIntervalMs,
    sshKeepaliveCountMax,
    // Drives the live-but-idle terminal reaper in ssh-ws-proxy: 0 = never reap
    // (the settings-page contract), > 0 = reap after this long without traffic
    // in either direction.
    sshIdleTimeoutMs: sshIdleTimeoutSec > 0 ? sshIdleTimeoutSec * 1000 : 0,
  };
}

export async function getOperationTaskListLimit(): Promise<number> {
  return getRuntimeSettingNumber("runtime.operationTaskListLimit");
}

/**
 * RDP session limits, managed by the same runtime settings as SSH timeouts
 * so both remote channels share one policy surface. Zero disables a limit —
 * the default keeps a healthy RDP session alive as long as its browser,
 * matching the SSH idle semantics.
 */
export async function getRdpSessionRuntimeConfig() {
  const values = await getRuntimeSettingNumbers([
    "runtime.rdpIdleTimeoutSec",
    "runtime.rdpMaxSessionSec",
  ]);
  return {
    idleTimeoutMs: values["runtime.rdpIdleTimeoutSec"] * 1000,
    maxSessionMs: values["runtime.rdpMaxSessionSec"] * 1000,
  };
}

export async function getAiProviderListLimit(): Promise<number> {
  return getRuntimeSettingNumber("runtime.aiProviderListLimit");
}

export async function getAiConversationListLimit(): Promise<number> {
  return getRuntimeSettingNumber("runtime.aiConversationListLimit");
}

export async function getAiInlineWaitSeconds(): Promise<number> {
  return getRuntimeSettingNumber("ai.inlineWaitSeconds");
}
