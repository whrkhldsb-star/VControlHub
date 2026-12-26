import { prisma } from "@/lib/db";
import { runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";

export const CHAT_LEASE_MS = 90_000;

/** A late heartbeat cannot revive its own claim or extend a continuation on the same question. */
export async function renewChatGeneration(messageId: string, token: string) {
  const count = await prisma.$executeRaw`UPDATE ai_messages
    SET "generationExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + ${CHAT_LEASE_MS} * interval '1 millisecond'
    WHERE id = ${messageId} AND role = 'user' AND "generationLease" = ${token}
      AND "generationExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')`;
  return { count };
}

type StreamLifetime = { signal?: AbortSignal; onStreamEnd?: () => void };

/** The HTTP response is ready at the first byte. Its lease lives through the last tool round and write. */
export function serveChatGeneration(
  messageId: string,
  token: string | undefined,
  request: AbortSignal | undefined,
  start: (lifetime: StreamLifetime) => Promise<Response>,
): Promise<Response> {
  if (!token) return start({ signal: request });
  const ready = Promise.withResolvers<Response>();
  const finished = Promise.withResolvers<void>();
  void runWithLeaseHeartbeat({
    jobId: messageId,
    leaseMs: CHAT_LEASE_MS,
    heartbeat: () => renewChatGeneration(messageId, token),
    run: async (lease) => {
      const signal = request ? AbortSignal.any([request, lease]) : lease;
      ready.resolve(await start({ signal, onStreamEnd: finished.resolve }));
      await finished.promise;
    },
  }).catch(ready.reject);
  return ready.promise;
}
