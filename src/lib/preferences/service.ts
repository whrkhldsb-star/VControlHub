import { z } from "zod";
import type { SessionPayload } from "@/lib/auth/session";
import { lockUserRow } from "@/lib/auth/user-lock";
import { prisma } from "@/lib/db";
import { normalizeUserPreferences } from "@/lib/settings/user-preferences";
import { normalizeUserPreferencesForSession } from "@/lib/auth/user-preferences";

export const preferencesSchema = z.object({
  defaultPage: z.string().optional(),
  dashboardWidgets: z.array(z.string()).optional(),
  notificationsEnabled: z.boolean().optional(),
  notificationSound: z.boolean().optional(),
  autoRefreshInterval: z.number().optional(),
  autoProbeEnabled: z.boolean().optional(),
  autoProbeIntervalSec: z.number().optional(),
  rdpAutoProbe: z.boolean().optional(),
});

/** Read saved layouts before filling defaults so older hidden-widget choices survive. */
export async function getUserPreferences(session: SessionPayload) {
  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { preferences: true },
  });
  return normalizeUserPreferencesForSession(user?.preferences, session);
}

/** Serialize partial saves from independent tabs before reading the layout to merge. */
export async function saveUserPreferences(session: SessionPayload, changes: z.infer<typeof preferencesSchema>) {
  return prisma.$transaction(async tx => {
    await lockUserRow(tx, session.userId);
    const user = await tx.user.findUnique({
      where: { id: session.userId },
      select: { preferences: true },
    });
    const merged = normalizeUserPreferencesForSession({
      ...normalizeUserPreferences(user?.preferences),
      ...changes,
    }, session);
    await tx.user.update({ where: { id: session.userId }, data: { preferences: merged } });
    return merged;
  });
}
