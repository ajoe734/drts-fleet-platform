import Link from "next/link";
import { notFound } from "next/navigation";
import type { TenantBookingApprovalRequestRecord } from "@drts/contracts";
import {
  CanvasBanner,
  CanvasCard,
  CanvasDL,
  CanvasPageHeader,
  CanvasPill,
  buildCanvasTheme,
} from "@drts/ui-web";
import { getTenantClient } from "@/lib/api-client";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";
import { ApprovalActions } from "./approval-actions";
import {
  approvalStatusTone,
  deriveApprovalRequestActions,
  extractApiErrorMessage,
  extractApiErrorStatusCode,
  formatApprovalTimestamp,
  isApprovalTimeoutBreached,
} from "./approval-request-view";

export const dynamic = "force-dynamic";

const th = buildCanvasTheme({
  surface: "tenant",
  dark: true,
  density: "compact",
});

const linkStyle = { color: th.accent, textDecoration: "none", fontWeight: 600 };

function formatPrincipalRef(
  ref: TenantBookingApprovalRequestRecord["approvers"][number],
) {
  return (
    ref.displayName?.trim() ||
    ref.userId ||
    ref.roleCode ||
    ref.costCenterCode ||
    ref.kind
  );
}

export default async function ApprovalRequestDetailPage({
  params,
}: {
  params: Promise<{ approvalRequestId: string }>;
}) {
  const { approvalRequestId } = await params;
  const locale = await getServerLocale();
  const client = await getTenantClient();

  let record: TenantBookingApprovalRequestRecord;
  try {
    record = await client.getApprovalRequest(approvalRequestId);
  } catch (error) {
    if (extractApiErrorStatusCode(error) === 404) {
      notFound();
    }
    return (
      <div style={{ padding: 24 }}>
        <CanvasBanner
          theme={th}
          tone="danger"
          icon="warn"
          title={t("approvalRequestDetail.error.title", locale)}
          body={extractApiErrorMessage(
            error,
            t("approvalRequestDetail.error.body", locale),
          )}
        />
      </div>
    );
  }

  const actions = deriveApprovalRequestActions(record.status);
  const timeoutBreached =
    record.status === "pending" &&
    isApprovalTimeoutBreached(record.timeoutAt);

  return (
    <div>
      <CanvasPageHeader
        theme={th}
        title={t("approvalRequestDetail.header.title", locale, {
          id: record.approvalRequestId,
        })}
        subtitle={t("approvalRequestDetail.header.subtitle", locale)}
      />

      <div style={{ padding: 24, display: "grid", gap: 16 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <CanvasPill theme={th} tone={approvalStatusTone(record.status)} dot>
            {record.status}
          </CanvasPill>
          <CanvasPill theme={th} tone="neutral">
            {record.approvalMode}
          </CanvasPill>
          {timeoutBreached ? (
            <CanvasPill theme={th} tone="danger" dot>
              {t("approvalRequestDetail.timeout.breached", locale)}
            </CanvasPill>
          ) : null}
        </div>

        <CanvasCard
          theme={th}
          title={t("approvalRequestDetail.summary.title", locale)}
        >
          <CanvasDL
            theme={th}
            cols={2}
            items={[
              {
                k: t("approvalRequestDetail.summary.booking", locale),
                v: (
                  <Link
                    href={`/bookings/${encodeURIComponent(record.bookingId)}`}
                    style={linkStyle}
                  >
                    {record.bookingId}
                  </Link>
                ),
                mono: true,
              },
              {
                k: t("approvalRequestDetail.summary.order", locale),
                v: record.orderId,
                mono: true,
              },
              {
                k: t("approvalRequestDetail.summary.created", locale),
                v: formatApprovalTimestamp(record.createdAt),
                mono: true,
              },
              {
                k: t("approvalRequestDetail.summary.timeout", locale),
                v: formatApprovalTimestamp(record.timeoutAt),
                mono: true,
              },
              {
                k: t("approvalRequestDetail.summary.escalatedAt", locale),
                v: formatApprovalTimestamp(record.escalatedAt),
                mono: true,
              },
              {
                k: t("approvalRequestDetail.summary.resolved", locale),
                v: formatApprovalTimestamp(record.resolvedAt),
                mono: true,
              },
              {
                k: t(
                  "approvalRequestDetail.summary.escalationTarget",
                  locale,
                ),
                v: record.escalationTarget
                  ? formatPrincipalRef(record.escalationTarget)
                  : "—",
              },
              {
                k: t("approvalRequestDetail.summary.ruleIds", locale),
                v: record.ruleIds.length > 0 ? record.ruleIds.join(", ") : "—",
                mono: true,
              },
            ]}
          />
        </CanvasCard>

        <CanvasCard
          theme={th}
          title={t("approvalRequestDetail.approvers.title", locale)}
        >
          {record.approvers.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {record.approvers.map((approver, index) => (
                <li key={`${approver.kind}-${index}`}>
                  {formatPrincipalRef(approver)}
                  {record.resolvedApproverUserIds.includes(
                    approver.userId ?? "",
                  )
                    ? ` (${t("approvalRequestDetail.approvers.resolved", locale)})`
                    : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ color: th.textMuted, fontSize: 12.5, margin: 0 }}>
              {t("approvalRequestDetail.approvers.empty", locale)}
            </p>
          )}
        </CanvasCard>

        <CanvasCard
          theme={th}
          title={t("approvalRequestDetail.decisions.title", locale)}
        >
          {record.decisions.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 8 }}>
              {record.decisions.map((decision) => (
                <li key={decision.decisionId}>
                  <strong>{decision.decision}</strong> ·{" "}
                  {decision.actorUserId}
                  {decision.actorRoleCode ? ` (${decision.actorRoleCode})` : ""}{" "}
                  · {formatApprovalTimestamp(decision.decidedAt)}
                  {decision.reasonCode ? (
                    <div style={{ color: th.textMuted, fontSize: 11.5 }}>
                      {decision.reasonCode}
                      {decision.reasonNote ? ` — ${decision.reasonNote}` : ""}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p style={{ color: th.textMuted, fontSize: 12.5, margin: 0 }}>
              {t("approvalRequestDetail.decisions.empty", locale)}
            </p>
          )}
        </CanvasCard>

        <CanvasCard
          theme={th}
          title={t("approvalRequestDetail.actions.title", locale)}
        >
          {actions.length > 0 ? (
            <ApprovalActions
              approvalRequestId={record.approvalRequestId}
              actions={actions}
              locale={locale}
            />
          ) : (
            <p style={{ color: th.textMuted, fontSize: 12.5, margin: 0 }}>
              {t("approvalRequestDetail.actions.none", locale, {
                status: record.status,
              })}
            </p>
          )}
        </CanvasCard>
      </div>
    </div>
  );
}
