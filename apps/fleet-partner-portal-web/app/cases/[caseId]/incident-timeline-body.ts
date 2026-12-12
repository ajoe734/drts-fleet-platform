import { t, type Locale } from "@/lib/translations";

// Incident writers persist the action and the formatted note. Use the original
// event parameters, since the incident's current status and assignee can change.
const notePatterns = new Map<string, RegExp>([
  [
    "incident_created",
    /^(?:Incident reported by (?<reporter>[\s\S]+)|Correlated from driver SOS event (?<eventNo>SOS-\d{14}-[0-9A-F]{6}))\.$/,
  ],
  [
    "status_changed",
    /^Status changed to (?<status>open|investigating|resolved|closed)\.$/,
  ],
  ["incident_assigned", /^Assigned to (?<assignee>[\s\S]+)\.$/],
  ["incident_resolved", /^Incident resolved\.$/],
  ["incident_closed", /^Incident closed\.$/],
  ["complaint_linked", /^Linked to complaint case (?<caseNo>[\s\S]+)\.$/],
  ["escalation_target_set", /^Escalation target set to (?<target>[a-z_]+)\.$/],
  [
    "severity_escalated",
    /^Severity changed from (?<previous>low|medium|high|critical) to (?<severity>low|medium|high|critical)\.$/,
  ],
  [
    "dispatch_exception_handoff",
    /^Incident created from dispatch exception on order (?<order>[^()\r\n]+) \(reason: (?<reason>[^()\r\n]+)\)\.$/,
  ],
  [
    "service_recovery_action",
    /^Service recovery: (?<recovery>[a-z_]+) - (?<note>[\s\S]+)$/,
  ],
  [
    "matching_suppression_activated",
    /^Driver (?<driver>[\s\S]+) matching suppressed until (?<expiry>\S+)\.$/,
  ],
  [
    "matching_suppression_extended",
    /^Driver matching suppression extended until (?<expiry>\S+): (?<reason>[\s\S]+)$/,
  ],
  [
    "matching_suppression_lifted",
    /^Driver matching suppression lifted because incident (?<status>resolved|closed)\.$/,
  ],
]);

const parameterLabelPrefixes = {
  status: "case.status",
  previous: "case.severity",
  severity: "case.severity",
  target: "case.timeline.escalationTarget",
  recovery: "case.timeline.recoveryAction",
};

export function formatIncidentTimelineBody(
  action: string,
  body: string,
  locale: Locale,
): string {
  if (
    action === "escalation_target_set" &&
    body === "Escalation target cleared."
  ) {
    return t("case.timeline.body.escalation_target_cleared", locale);
  }

  const match = notePatterns.get(action)?.exec(body);
  if (!match || match[0] !== body) return body;

  const params = { ...match.groups };
  if (params.expiry) {
    const expiry = new Date(params.expiry);
    if (
      !Number.isFinite(expiry.getTime()) ||
      expiry.toISOString() !== params.expiry
    ) {
      return body;
    }
  }
  for (const [parameter, prefix] of Object.entries(parameterLabelPrefixes)) {
    const code = params[parameter];
    if (code === undefined) continue;
    const key = prefix + "." + code;
    const label = t(key, locale);
    if (label === key) return body;
    params[parameter] = label;
  }
  const template = params.eventNo ? "incident_created_from_sos" : action;
  return t("case.timeline.body." + template, locale, params);
}
