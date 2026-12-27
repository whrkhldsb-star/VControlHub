/** Sample contracts shared by collectors, alert rules, playbooks and status writers. */
export { canAlertRuleTargetTeam, sampledEndpoint, sampledServerScope, type HealthEndpoint } from "./sample-scope";
export { isUnmanageable } from "./manageability";
export { createRateBaselines } from "./rate-baselines";
export type { HealthStatus, HostFacts, ServerHealth, ServerMetrics } from "./server-samples";
