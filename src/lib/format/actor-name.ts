/** Who acted, as a timeline or task row names them: the display name, else the username, else null. */
export function actorName(user?: { username?: string | null; displayName?: string | null } | null): string | null {
  if (!user) return null;
  return user.displayName || user.username || null;
}
