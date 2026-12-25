export const EXPECTED_TEAM_HEADER = "x-vch-expected-team";
export const EXPECTED_USER_HEADER = "x-vch-expected-user";

export function encodeExpectedTeam(id: string | null): string;
export function encodeExpectedTeam(id: string | null | undefined): string | undefined;
export function encodeExpectedTeam(id: string | null | undefined): string | undefined {
  return id === undefined ? undefined : id === null ? "all" : `team:${encodeURIComponent(id)}`;
}

/** Undefined means an unrecognized wire value, never the explicit All scope. */
export function decodeExpectedTeam(value: string): string | null | undefined {
  if (value === "all") return null;
  if (!value.startsWith("team:")) return undefined;
  try {
    const id = decodeURIComponent(value.slice(5));
    return encodeExpectedTeam(id) === value ? id : undefined;
  } catch {
    return undefined;
  }
}
