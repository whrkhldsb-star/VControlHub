import { getRuntimeSettingNumber } from "@/lib/settings/runtime";

/** The escalation window a new rule starts with when none is given (a platform setting). Each rule then keeps its own. */
export function defaultAlertEscalationMinutes() {
  return getRuntimeSettingNumber("alerts.defaultEscalationMinutes");
}
