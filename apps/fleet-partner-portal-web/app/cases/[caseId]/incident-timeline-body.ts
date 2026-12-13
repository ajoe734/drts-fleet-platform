import { t, type Locale } from "@/lib/translations";
import type {
  FleetCaseItem,
  FleetCaseTimelineEvent,
} from "@/lib/fleet-portal-data.server";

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

export function formatIncidentDescription(
  incident: FleetCaseItem,
  timeline: FleetCaseTimelineEvent[],
  locale: Locale,
): string {
  const { id, desc, relatedOrder: order } = incident;
  const creation = timeline.find(
    (event) =>
      event.caseId === id &&
      (event.t === "incident_created" ||
        event.t === "dispatch_exception_handoff"),
  );
  if (creation?.t === "incident_created") {
    const presentation = creation.presentation;
    if (presentation?.kind === "complaint_escalation") {
      return t(
        "case.detail.description.complaintEscalation",
        locale,
        presentation,
      );
    }
    const eventNo = notePatterns.get(creation.t)?.exec(creation.body)
      ?.groups?.eventNo;
    if (
      eventNo &&
      desc === `Driver SOS ${eventNo} submitted from the driver app.`
    ) {
      return t("case.detail.description.driverSos", locale, { eventNo });
    }
  }

  if (creation?.t === "dispatch_exception_handoff" && order) {
    const handoff = `Incident created from dispatch exception on order ${order} (reason: `;
    if (!creation.body.startsWith(handoff) || !creation.body.endsWith(")."))
      return desc;
    const reason = creation.body.slice(handoff.length, -2);
    if (!reason) return desc;

    const prefix = `Dispatch exception ${reason} on order ${order}: `;
    if (desc.startsWith(prefix)) {
      return t("case.detail.description.dispatchWithNote", locale, {
        order,
        reason,
        note: desc.slice(prefix.length),
      });
    }
    if (
      desc === `Dispatch exception ${reason} escalated from order ${order}.`
    ) {
      return t("case.detail.description.dispatch", locale, { order, reason });
    }
  }
  return desc;
}
