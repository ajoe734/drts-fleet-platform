"use client";

import { useState, useTransition } from "react";
import type { ResourceActionDescriptor } from "@drts/contracts";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasPill,
  buildCanvasTheme,
} from "@drts/ui-web";
import { t, type Locale } from "@/lib/translations";
import {
  approveTenantApprovalRequestAction,
  escalateTenantApprovalRequestAction,
  rejectTenantApprovalRequestAction,
  type ApprovalRequestActionResult,
} from "./actions";

const theme = buildCanvasTheme({
  surface: "tenant",
  dark: true,
  density: "compact",
});

function actionLabel(action: string, locale: Locale): string {
  switch (action) {
    case "approve":
      return t("approvalRequestDetail.action.approve", locale);
    case "reject":
      return t("approvalRequestDetail.action.reject", locale);
    case "escalate":
      return t("approvalRequestDetail.action.escalate", locale);
    default:
      return action;
  }
}

function actionTone(
  riskLevel: ResourceActionDescriptor["riskLevel"],
): "danger" | "warn" | "neutral" {
  if (riskLevel === "high") return "danger";
  if (riskLevel === "medium") return "warn";
  return "neutral";
}

export function ApprovalActions({
  approvalRequestId,
  actions,
  locale,
}: {
  approvalRequestId: string;
  actions: ResourceActionDescriptor[];
  locale: Locale;
}) {
  const [pending, startTransition] = useTransition();
  const [selectedAction, setSelectedAction] =
    useState<ResourceActionDescriptor | null>(null);
  const [reason, setReason] = useState("");

  function handle(run: () => Promise<ApprovalRequestActionResult>) {
    startTransition(async () => {
      const result = await run();
      if (!result.ok) {
        window.alert(
          t("approvalRequestDetail.action.failed", locale, {
            message: result.message,
          }),
        );
        return;
      }
      setSelectedAction(null);
      setReason("");
    });
  }

  function onConfirm() {
    if (!selectedAction) return;
    if (selectedAction.requiresReason && !reason.trim()) return;

    switch (selectedAction.action) {
      case "approve":
        handle(() =>
          approveTenantApprovalRequestAction(approvalRequestId, reason),
        );
        return;
      case "reject":
        handle(() =>
          rejectTenantApprovalRequestAction(approvalRequestId, reason),
        );
        return;
      case "escalate":
        handle(() =>
          escalateTenantApprovalRequestAction(approvalRequestId, reason),
        );
        return;
      default:
        window.alert(
          t("approvalRequestDetail.action.unsupported", locale, {
            action: selectedAction.action,
          }),
        );
    }
  }

  return (
    <>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {actions.map((action) => (
          <CanvasBtn
            key={action.action}
            theme={theme}
            size="sm"
            variant={action.riskLevel === "high" ? "primary" : "secondary"}
            danger={action.riskLevel === "high"}
            disabled={!action.enabled || pending}
            onClick={() => {
              setSelectedAction(action);
              setReason("");
            }}
          >
            {actionLabel(action.action, locale)}
          </CanvasBtn>
        ))}
      </div>

      {selectedAction ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 70,
            background: "rgba(2,6,23,0.66)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
          }}
          onClick={() => {
            if (!pending) setSelectedAction(null);
          }}
        >
          <div
            style={{ width: "min(440px, 100%)" }}
            onClick={(event) => event.stopPropagation()}
          >
            <CanvasCard
              theme={theme}
              title={
                <span
                  style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
                >
                  {actionLabel(selectedAction.action, locale)}
                  <CanvasPill theme={theme} tone={actionTone(selectedAction.riskLevel)}>
                    {selectedAction.riskLevel}
                  </CanvasPill>
                </span>
              }
              subtitle={approvalRequestId}
            >
              {selectedAction.requiresReason ? (
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  icon="warn"
                  title={t("approvalRequestDetail.action.highRisk", locale)}
                  body={t("approvalRequestDetail.action.reasonRequiredHint", locale)}
                />
              ) : (
                <CanvasBanner
                  theme={theme}
                  tone="info"
                  icon="info"
                  title={t("approvalRequestDetail.action.optionalNote", locale)}
                  body={t(
                    "approvalRequestDetail.action.optionalNoteHint",
                    locale,
                  )}
                />
              )}

              <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
                <label
                  style={{
                    display: "grid",
                    gap: 6,
                    color: theme.text,
                    fontSize: 12.5,
                    fontWeight: 600,
                  }}
                >
                  {t("approvalRequestDetail.action.reasonLabel", locale)}
                  <textarea
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    rows={4}
                    style={{
                      width: "100%",
                      resize: "vertical",
                      borderRadius: 10,
                      border: `1px solid ${theme.border}`,
                      background: theme.surfaceHi,
                      color: theme.text,
                      padding: "10px 12px",
                      font: "inherit",
                    }}
                  />
                </label>
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: 8,
                  marginTop: 16,
                }}
              >
                <CanvasBtn
                  theme={theme}
                  onClick={() => {
                    if (!pending) setSelectedAction(null);
                  }}
                  disabled={pending}
                >
                  {t("approvalRequestDetail.action.cancel", locale)}
                </CanvasBtn>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  danger={selectedAction.riskLevel === "high"}
                  disabled={
                    pending ||
                    (!!selectedAction.requiresReason && !reason.trim())
                  }
                  onClick={onConfirm}
                >
                  {pending
                    ? t("approvalRequestDetail.action.working", locale)
                    : t("approvalRequestDetail.action.confirm", locale)}
                </CanvasBtn>
              </div>
            </CanvasCard>
          </div>
        </div>
      ) : null}
    </>
  );
}
