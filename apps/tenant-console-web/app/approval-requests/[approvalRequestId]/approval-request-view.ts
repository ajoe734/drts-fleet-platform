import type {
  ApproveTenantBookingApprovalRequestCommand,
  EscalateTenantBookingApprovalRequestCommand,
  RejectTenantBookingApprovalRequestCommand,
  ResourceActionDescriptor,
  TenantBookingApprovalRequestStatus,
} from "@drts/contracts";
import type { CanvasTone } from "@drts/ui-web";

/**
 * The tenant approval-request API requires a stable `reasonCode` on reject
 * (`tenant-partner.service.ts`'s `requireNonBlank(command.reasonCode, ...)`),
 * distinct from the free-text `reasonNote` the tenant admin types. Matches
 * the ops-console `approval-requests` page's established fixed-reasonCode
 * pattern (`"ops_triage_rejected"`) rather than exposing a second free-text
 * field for a value the backend only stores, never branches on.
 */
export const APPROVAL_REJECT_REASON_CODE = "tenant_admin_rejected";

export function deriveApprovalRequestActions(
  status: TenantBookingApprovalRequestStatus,
): ResourceActionDescriptor[] {
  if (status !== "pending") {
    return [];
  }
  return [
    { action: "approve", enabled: true, riskLevel: "medium" },
    {
      action: "reject",
      enabled: true,
      requiresReason: true,
      riskLevel: "high",
    },
    { action: "escalate", enabled: true, riskLevel: "medium" },
  ];
}

export function approvalStatusTone(
  status: TenantBookingApprovalRequestStatus,
): CanvasTone {
  switch (status) {
    case "approved":
      return "success";
    case "rejected":
    case "timeout_escalated":
      return "danger";
    case "pending":
      return "warn";
    case "cancelled_by_re_evaluation":
    default:
      return "neutral";
  }
}

function trimmedOrUndefined(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildApproveCommand(
  reasonNote: string,
): ApproveTenantBookingApprovalRequestCommand {
  const note = trimmedOrUndefined(reasonNote);
  return note ? { reasonNote: note } : {};
}

export function buildRejectCommand(
  reasonNote: string,
): RejectTenantBookingApprovalRequestCommand {
  const note = trimmedOrUndefined(reasonNote);
  return {
    reasonCode: APPROVAL_REJECT_REASON_CODE,
    ...(note ? { reasonNote: note } : {}),
  };
}

export function buildEscalateCommand(
  reasonNote: string,
): EscalateTenantBookingApprovalRequestCommand {
  const note = trimmedOrUndefined(reasonNote);
  return note ? { reasonNote: note } : {};
}

export function formatApprovalTimestamp(
  value: string | null | undefined,
): string {
  if (!value) {
    return "—";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return "—";
  }
  return value.slice(0, 16).replace("T", " ");
}

export function isApprovalTimeoutBreached(
  timeoutAt: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!timeoutAt) {
    return false;
  }
  const timeoutAtMs = Date.parse(timeoutAt);
  if (!Number.isFinite(timeoutAtMs)) {
    return false;
  }
  return timeoutAtMs <= now;
}

/**
 * The API client's `ApiClientError` can cross a server/client module
 * boundary as a plain object that fails `instanceof` (Next.js server
 * action/component serialization), so this duck-types the same shape
 * `apps/tenant-console-web/app/users/user-actions.ts`'s
 * `isApiClientErrorLike` already relies on, scoped to just the status code
 * this page branches on.
 */
export function extractApiErrorStatusCode(error: unknown): number | null {
  if (!error || typeof error !== "object") {
    return null;
  }
  const candidate = error as Record<string, unknown>;
  return typeof candidate.statusCode === "number"
    ? candidate.statusCode
    : null;
}

/**
 * `ApiClientError.message` (the `Error` base-class field) is the generic
 * `"API error 503: ...rawBody"` string -- the human-readable server message
 * lives in `apiMessage` instead. Falls back to `Error#message` for a
 * non-API error (network failure, etc.) so a real failure is never swallowed
 * into the generic fallback copy.
 */
export function extractApiErrorMessage(
  error: unknown,
  fallback: string,
): string {
  if (error && typeof error === "object") {
    const candidate = error as Record<string, unknown>;
    if (typeof candidate.apiMessage === "string" && candidate.apiMessage) {
      return candidate.apiMessage;
    }
  }
  return error instanceof Error ? error.message : fallback;
}
