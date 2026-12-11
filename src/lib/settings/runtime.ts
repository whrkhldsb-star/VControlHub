import { prisma } from "@/lib/db";
import { RUNTIME_SETTING_DEFINITIONS, type RuntimeSettingKey } from "./runtime-definitions";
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

/** Like readPersistedRuntimeSettingNumber, but a database error is thrown, not reported as "no row". */
export async function readPersistedRuntimeSettingNumberStrict(key: RuntimeSettingKey): Promise<number | null> {
  const settingDelegate = (prisma as unknown as { setting?: RuntimeSettingDelegate }).setting;
  if (!settingDelegate?.findUnique) return null;
  const row = await settingDelegate.findUnique({ where: { key }, select: { value: true } });
  if (!row?.value) return null;
  try {
    return Number(normalizeRuntimeSettingValue(key, row.value));
  } catch {
    return null;
  }
}

export async function getRuntimeSettingSummaries(): Promise<RuntimeSettingSummaryDto[]> {
  const keys = Object.keys(RUNTIME_SETTING_DEFINITIONS) as RuntimeSettingKey[];
  const rows = await prisma.setting.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true },
    take: 500, // P2: keys 已外部限,500 作 hard 上界
  });
  const rowMap = new Map(rows.map((row) => [row.key, row.value]));
  return keys.map((key) => resolveRuntimeSettingSummary(key, rowMap.get(key)));
}

type RuntimeSettingDelegate = {
  findUnique?: (args: { where: { key: string }; select: { value: true } }) => Promise<{ value: string | null } | null>;
  findMany?: (args: {
    where: { key: { in: string[] } };
    select: { key: true; value: true };
  }) => Promise<Array<{ key: string; value: string | null }> | null | undefined>;
};

/** Destructive consumers may use the default only after a successful lookup. */
export async function getRuntimeSettingNumberStrict(key: RuntimeSettingKey): Promise<number> {
  const row = await prisma.setting.findUnique({ where: { key }, select: { value: true } });
  if (row === null || row.value === "") return getRuntimeSettingFallback(key);
  return Number(normalizeRuntimeSettingValue(key, row.value));
}

export async function getRuntimeSettingNumber(key: RuntimeSettingKey): Promise<number> {
  try {
    return await getRuntimeSettingNumberStrict(key);
  } catch {
    return getRuntimeSettingFallback(key);
  }
}

/** Return null if the batch read is unavailable so callers can retry per key. */
async function readRuntimeSettingValues(
  keys: readonly RuntimeSettingKey[],
): Promise<Map<string, string> | null> {
  try {
    const settingDelegate = (prisma as unknown as { setting?: RuntimeSettingDelegate }).setting;
    if (!settingDelegate?.findMany) return null;
    const rows = await settingDelegate.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, value: true },
    });
    if (!Array.isArray(rows)) return null;
    const values = new Map<string, string>();
    for (const row of rows) {
      if (row?.key && row.value) values.set(row.key, row.value);
    }
    return values;
  } catch {
    return null;
  }
}

/** Batch read of N runtime settings, falling back per key when unavailable. */
export async function getRuntimeSettingNumbers(
  keys: readonly RuntimeSettingKey[],
): Promise<Record<RuntimeSettingKey, number>> {
  const resolved = {} as Record<RuntimeSettingKey, number>;
  const values = await readRuntimeSettingValues(keys);
  if (!values) {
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
  const SSH_KEEPALIVE_COUNT_MAX_CAP = 60;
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
