import { alertValueText } from "@/lib/alert/metric-unit";
import { alertOperatorSign } from "@/lib/alert/operator";

import type { AlertIncident } from "./alert-rule-types";
import { knownLabel } from "@/lib/i18n/core";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Incidents store an English title and message for outbound channels; the
 * page rebuilds both from the incident's structured fields in the viewer's
 * language and keeps the stored text for metrics it cannot name. Not a client
 * module: the dashboard names the newest open incident the same way on the server.
 */
export function incidentTitle(incident: Pick<AlertIncident, "title" | "serverName" | "metric">, t: Translate): string {
  const metric = knownLabel(t, `alertRulesPage.createForm.metric.${incident.metric}`);
  return metric === null ? incident.title : t("alertRulesPage.incidents.itemTitle", { server: incident.serverName, metric });
}

export function incidentDetail(
  incident: Pick<AlertIncident, "message" | "metric" | "ruleName" | "operator" | "threshold" | "value">,
  t: Translate,
): string {
  if (incident.metric === "server_offline") return t("alertRulesPage.incidents.detailOffline", { rule: incident.ruleName ?? "" });
  // Which services and what is wrong with each: the sentence the rule stored, not a count beside its threshold.
  if (incident.metric === "service_down") return incident.message;
  if (knownLabel(t, `alertRulesPage.createForm.metric.${incident.metric}`) === null) {
    const { message: notification, ruleName } = incident;
    return ruleName && !notification.includes(ruleName) ? `${ruleName} · ${notification}` : notification;
  }
  return t("alertRulesPage.incidents.detail", {
    rule: incident.ruleName ?? "",
    operator: alertOperatorSign(incident.operator),
    threshold: alertValueText(incident.metric, incident.threshold, t),
    value: alertValueText(incident.metric, incident.value, t),
  });
}
