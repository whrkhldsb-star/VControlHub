/** Browser-safe: what the page of a remote desktop learns about an account Windows refuses. */

/** `usable`: Windows holds nothing against the account itself. */
export type WindowsAccountStanding = "locked" | "disabled" | "expired" | "passwordExpired" | "usable";

export type WindowsAccountState = {
  account: string;
  state: WindowsAccountStanding;
  /** Until Windows lifts the lock by itself; null when it does not, or when it is not locked. */
  unlocksInSeconds: number | null;
  /** The wrong passwords of the last hour by where they came from, most first: a program on the server, or an address. */
  failures: { from: string; local: boolean; count: number }[];
  /** This account may file the command that lifts the lock. */
  canUnlock: boolean;
};

export type AccountUnlockFiled = { commandId: string; waitsForApproval: boolean };
