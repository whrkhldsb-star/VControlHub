import { clearAccountLoginLockouts, recordLoginFailure, reserveLoginAttempt, type LoginLockoutPolicy } from "@/lib/rate-limit";

/** Resolve the live thresholds for each operation, including after a slow credential check. */
async function loginLockoutPolicy(): Promise<LoginLockoutPolicy> {
  try {
    const { getRuntimeSettingNumbers } = await import("@/lib/settings/runtime");
    const values = await getRuntimeSettingNumbers([
      "security.loginLockoutClientFailures",
      "security.loginLockoutAccountFailures",
      "security.loginLockoutMinutes",
    ]);
    return {
      clientFailures: values["security.loginLockoutClientFailures"],
      accountFailures: values["security.loginLockoutAccountFailures"],
      lockoutMs: values["security.loginLockoutMinutes"] * 60 * 1000,
    };
  } catch {
    return { clientFailures: 5, accountFailures: 25, lockoutMs: 15 * 60 * 1000 };
  }
}

export async function reserveLoginAttemptAsync(username: string, clientIp?: string | null) {
  return reserveLoginAttempt(username, clientIp, await loginLockoutPolicy());
}

export async function recordLoginFailureAsync(username: string, clientIp?: string | null) {
  return recordLoginFailure(username, clientIp, await loginLockoutPolicy());
}

export async function clearAccountLoginLockoutsAsync(username: string) {
  return clearAccountLoginLockouts(username, await loginLockoutPolicy());
}
