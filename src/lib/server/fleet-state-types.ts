/** Browser-safe names of what an enabled server is now; the classification itself is in `fleet-state.ts`. */

/** `unchecked`: never sampled, or the newest verdict is too old to say. */
export type FleetState = "online" | "offline" | "unmanageable" | "unchecked";
export const FLEET_STATES = ["online", "offline", "unmanageable", "unchecked"] as const satisfies readonly FleetState[];
export type FleetCounts = Record<FleetState, number>;
