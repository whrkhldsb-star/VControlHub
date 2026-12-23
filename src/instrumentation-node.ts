/**
 * Next.js instrumentation hook — single entry point for server-side bootstrap.
 *
 * Responsibilities (in order):
 *   1. Sentry server-side init (APM / error tracking).
 *   2. Prime settings used by synchronous callers; release conversations whose answer the last process did not finish.
 *   3. Start durable-job workers via the central lifecycle orchestrator.
 *      Production systemd disables this in the web process and runs
 *      `dist/worker.js`; development keeps the convenient in-process mode.
 *   4. Verify ADMIN_INITIAL_PASSWORD (env) matches the DB hash;
 *      log-only, never throws (don't lock out production on bootstrap).
 *   5. Fire-and-forget probe of the direct gateway public-port
 *      exposure; warns the operator if 31888 is reachable from the public IP.
 *
 * Test mode: VITEST / NODE_ENV=test is detected inside
 * `startWorkerLifecycle()` and short-circuits before any worker timers
 * are armed.
 *
 * History: commit 8ec51ae (Sentry integration) accidentally truncated
 * this file down to just `registerServerSentry()`, regressing items
 * 2-5 above. Restored here.
 */
import { registerServerSentry } from "@/lib/monitoring/sentry.server";
import { createLogger } from "@/lib/logging";

const logger = createLogger("instrumentation");

export async function register() {
  // 1) Sentry first so subsequent boot errors are captured.
  registerServerSentry();

  // 2) Settings read by synchronous callers (SSH host-key pin, upload
  //     limits …) are loaded before the first request uses them.
  try {
    const { primeSettingCaches } = await import("./lib/settings/prime");
    await primeSettingCaches();
  } catch (err) {
    logger.error("Setting cache prime failed", err);
  }

  // Answers the last web process was writing ended with it.
  try {
    const { releaseAbandonedGenerations } = await import("./lib/ai/chat-generation");
    const released = await releaseAbandonedGenerations();
    if (released > 0) logger.info("Released conversations whose answer was cut off by the restart", { released });
  } catch (err) {
    logger.error("Releasing cut-off answers failed", err);
  }

  // 3) Start all durable-job workers unless this process has the kill switch.
  try {
    const { startWorkerLifecycle } = await import("./lib/composition/worker-startup");
    await startWorkerLifecycle();
  } catch (err) {
    logger.error("Worker lifecycle startup failed", err);
  }

  // 4) Admin bootstrap credential check.
  //    After the admin rotates the password in-app, env is bootstrap-only and
  //    mismatch is expected (ok/mode=rotated). Read-only + log-only; never throw.
  try {
    const { verifyAdminPasswordConsistency } = await import("./lib/auth/bootstrap");
    const result = await verifyAdminPasswordConsistency();
    if (result.ok) {
      logger.info("Admin password consistency OK", {
        username: result.username,
        mode: result.mode,
      });
    } else {
      logger.error("Admin password consistency check failed", {
        reason: result.reason,
        message: result.message,
      });
    }
  } catch (err) {
    logger.error("Admin password consistency check errored", err);
  }

  // 5) Startup public-exposure probe for the direct gateway.
  //    fire-and-forget (setImmediate inside), 3s timeout, warning only.
  try {
    const { scheduleDirectGatewayExposureProbe } = await import("./lib/server/direct-gateway-probe");
    scheduleDirectGatewayExposureProbe();
  } catch (err) {
    logger.error("Direct gateway probe schedule failed", err);
  }
}
