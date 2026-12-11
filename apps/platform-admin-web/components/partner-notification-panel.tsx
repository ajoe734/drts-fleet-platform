"use client";

import React, { useEffect, useState, useCallback } from "react";
import { usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME } from "@drts/contracts";

import {
  buildCanvasTheme,
  CanvasBtn,
  CanvasCard,
  CanvasPill,
  CanvasDL,
  CanvasField,
  CanvasBanner,
  CanvasIcon,
  CanvasEmptyState,
  CanvasTable,
  CanvasKPI,
} from "@drts/ui-web";

import { resolveCrossAppHref } from "./assistant/route-context";

const PN_RETRY_INFLIGHT_STATUSES = new Set(["queued", "pending", "sending"]);

export function PanelActionBtn({
  theme,
  descriptor,
  label,
  en,
  icon,
  onClick,
  size = "sm",
  variant,
}: any) {
  if (!descriptor) return null;
  const isHigh = descriptor.riskLevel === "high";
  const resolvedVariant =
    variant ?? (descriptor.riskLevel === "medium" ? "primary" : "secondary");
  return (
    <div
      title={
        !descriptor.enabled
          ? descriptor.reason || descriptor.disabledReasonCode
          : undefined
      }
    >
      <CanvasBtn
        theme={theme}
        size={size}
        danger={isHigh}
        variant={resolvedVariant}
        onClick={descriptor.enabled ? onClick : undefined}
        disabled={!descriptor.enabled}
        icon={icon}
      >
        {label}
        {en && <span style={{ opacity: 0.72 }}> · {en}</span>}
      </CanvasBtn>
    </div>
  );
}

function PnBinding({
  theme: th,
  binding,
  testStatus,
  t,
  onEdit,
  canWriteBinding,
  tenantId,
  canWriteWebhooks,
}: any) {
  const state = binding ? binding.state : "none";
  const PN_BIND: Record<string, [string, any]> = {
    ready: [t("partnerNotification.state.ready"), "success"],
    test_pending: [t("partnerNotification.state.test_pending"), "warn"],
    disabled: [t("partnerNotification.state.disabled"), "neutral"],
  };
  const TEST_STATUS: Record<string, [string, any]> = {
    passed_current: [t("partnerNotification.testStatus.passed_current"), "success"],
    passed_stale: [t("partnerNotification.testStatus.passed_stale"), "warn"],
    failed: [t("partnerNotification.testStatus.failed"), "danger"],
    none: [t("partnerNotification.testStatus.none"), "neutral"],
  };

  const m = PN_BIND[state] || [t("partnerNotification.unknown"), "neutral"];
  const testDisplay =
    TEST_STATUS[testStatus] || [t("partnerNotification.testStatus.none"), "neutral"];

  const ZH_MAP: Record<string, string> = {
    assignment_disclosure_ready:
      t("partnerNotification.event.assignment_disclosure_ready") ??
      "派車揭露就緒",
    assignment_replaced:
      t("partnerNotification.event.assignment_replaced") ?? "派車已更換",
    eta_changed: t("partnerNotification.event.eta_changed") ?? "ETA 變更",
    driver_arrived:
      t("partnerNotification.event.driver_arrived") ?? "駕駛已抵達",
    receipt_ready: t("partnerNotification.event.receipt_ready") ?? "收據就緒",
  };
  const PN_EVENTS: [string, string, string][] = Object.entries(
    PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
  ).map(([k, v]) => [k, v, ZH_MAP[k] || k]);

  return (
    <CanvasCard
      theme={th}
      title={
        t("partnerNotification.binding.title") ??
        "通知綁定 · Notification Binding"
      }
      subtitle={t("partnerNotification.binding.subtitle")}
      actions={
        <>
          <CanvasBtn
            theme={th}
            size="xs"
            icon="edit"
            onClick={onEdit}
            disabled={!canWriteBinding}
          >
            {t("partnerNotification.edit") ?? "編輯綁定"}
          </CanvasBtn>
          <CanvasPill theme={th} tone={m[1] as any} dot>
            {m[0]}
            <span
              style={{
                marginLeft: 4,
                opacity: 0.6,
                fontFamily: th.monoFamily,
                fontSize: 9,
              }}
            >
              {state}
            </span>
          </CanvasPill>
        </>
      }
    >
      <CanvasDL
        theme={th}
        cols={2}
        items={[
          {
            k: "webhookId",
            v: (
              <span style={{ fontFamily: th.monoFamily }}>
                {binding?.webhookId || "—"}{" "}
                {tenantId && canWriteWebhooks ? (
                  <a
                    href={resolveCrossAppHref({
                      targetApp: "tenant-console",
                      route: `/api/auth/tenant/login?tenant_id=${encodeURIComponent(tenantId)}&redirect_uri=${encodeURIComponent("/webhooks")}`,
                      resourceType: "webhook",
                      resourceId: "",
                      openMode: "new_tab",
                      label: "Webhooks",
                    })}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <CanvasBtn theme={th} size="xs" variant="ghost" icon="ext">
                      {t("partnerNotification.webhookHelp")}
                    </CanvasBtn>
                  </a>
                ) : (
                  <CanvasBtn
                    theme={th}
                    size="xs"
                    variant="ghost"
                    icon="ext"
                    disabled
                  >
                    {t("partnerNotification.webhookHelp")}
                  </CanvasBtn>
                )}
              </span>
            ),
          },
          {
            k: t("partnerNotification.dl.endpointUrl"),
            v: binding?.endpointUrl || "—",
            mono: true,
          },
          {
            k: t("partnerNotification.dl.endpointFingerprint"),
            v: binding?.endpointFingerprint || t("partnerNotification.unknown"),
            mono: true,
          },
          { k: "version", v: String(binding?.version || 0), mono: true },
          {
            k: t("partnerNotification.dl.lastTest"),
            v: (
              <CanvasPill theme={th} tone={testDisplay[1] as any} dot>
                {testDisplay[0]}
              </CanvasPill>
            ),
          },
          {
            k: t("partnerNotification.dl.testedAt"),
            v:
              testStatus === "none"
                ? "—"
                : binding?.validatedAt
                  ? `${new Date(binding.validatedAt).toLocaleString()} · fp:${binding.validatedEndpointFingerprint}`
                  : "—",
            mono: true,
          },
          {
            k: t("partnerNotification.dl.updatedAt"),
            v: binding?.updatedAt
              ? new Date(binding.updatedAt).toLocaleString()
              : "—",
            mono: false,
          },
          {
            k: t("partnerNotification.dl.secretKey"),
            v: (
              <span style={{ fontFamily: th.monoFamily }}>
                {t("partnerNotification.secretHidden")}
              </span>
            ),
          },
        ]}
      />
      <div style={{ marginTop: 10 }}>
        <div
          style={{
            fontSize: 11,
            fontWeight: 700,
            color: th.textMuted,
            marginBottom: 6,
          }}
        >
          {t("partnerNotification.subscribedEvents")}
        </div>
        {state === "disabled" ? (
          <span style={{ fontSize: 11.5, color: th.textDim }}>
            {t("partnerNotification.disabledDesc")}
          </span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {(binding?.eventTypes || []).map((i: string) => {
              const row = PN_EVENTS.find((e) => e[0] === i);
              return (
                <div
                  key={i}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 11.5,
                  }}
                >
                  <CanvasPill theme={th} tone="accent">
                    {i}
                  </CanvasPill>
                  <CanvasIcon
                    name="chevR"
                    size={11}
                    style={{ color: th.textDim }}
                  />
                  <span
                    style={{ fontFamily: th.monoFamily, color: th.textMuted }}
                  >
                    {row ? row[1] : i}
                  </span>
                  <span style={{ color: th.textDim }}>{row ? row[2] : ""}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </CanvasCard>
  );
}

function PnLifecycle({
  theme: th,
  binding,
  testStatus,
  testingState,
  enableState,
  disableState,
  resumeState,
  canWriteBinding,
  onTest,
  onEnable,
  onDisable,
  onResume,
  t,
}: any) {
  const state = binding ? binding.state : "none";
  const isPending =
    testingState === "pending" ||
    enableState === "pending" ||
    disableState === "pending" ||
    resumeState === "pending";
  const canEnable = state === "test_pending" && testStatus === "passed_current";
  const canMutate = canWriteBinding;
  const enableReason =
    state === "ready"
      ? "already_enabled"
      : state === "disabled"
        ? "use_resume"
        : testStatus === "passed_stale"
          ? "ENDPOINT_FINGERPRINT_CHANGED"
          : testStatus === "failed"
            ? "LAST_TEST_FAILED"
            : "TEST_REQUIRED";

  return (
    <CanvasCard
      theme={th}
      title={t("partnerNotification.lifecycleCtrl")}
      subtitle="test → enable · disable · resume"
    >
      {!canMutate && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="warn"
            icon="lock"
            title={t("partnerNotification.permissionDenied")}
            body={t("partnerNotification.lifecycleCtrl.permissionBody")}
          />
        </div>
      )}
      {testingState === "rejected" && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.testRejected")}
            body={t("partnerNotification.testRejectedBody")}
            actions={
              <CanvasBtn
                theme={th}
                size="xs"
                icon="refresh"
                disabled={!canMutate || isPending}
                onClick={onTest}
              >
                {t("partnerNotification.retest") ?? "重測"}
              </CanvasBtn>
            }
          />
        </div>
      )}
      {enableState === "failed" && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.enableFailed")}
            body={t("partnerNotification.enableFailedBody")}
            actions={
              <CanvasBtn
                theme={th}
                size="xs"
                icon="refresh"
                disabled={!canMutate || isPending || !canEnable}
                onClick={onEnable}
              >
                {t("partnerNotification.retry") ?? "重試"}
              </CanvasBtn>
            }
          />
        </div>
      )}
      {disableState === "failed" && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.disableFailed")}
            body={t("partnerNotification.disableFailedBody")}
            actions={
              <CanvasBtn
                theme={th}
                size="xs"
                icon="refresh"
                disabled={!canMutate || isPending}
                onClick={onDisable}
              >
                {t("partnerNotification.retry") ?? "重試"}
              </CanvasBtn>
            }
          />
        </div>
      )}
      {resumeState === "failed" && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.resumeFailed")}
            body={t("partnerNotification.resumeFailedBody")}
            actions={
              <CanvasBtn
                theme={th}
                size="xs"
                icon="refresh"
                disabled={!canMutate || isPending}
                onClick={onResume}
              >
                {t("partnerNotification.retry") ?? "重試"}
              </CanvasBtn>
            }
          />
        </div>
      )}
      {testStatus === "failed" && testingState !== "rejected" && (
        <div style={{ marginBottom: 10 }}>
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.testFailedAck")}
            body={t("partnerNotification.testFailedAckBody")}
            actions={
              <CanvasBtn
                theme={th}
                size="xs"
                icon="refresh"
                disabled={!canMutate || isPending}
                onClick={onTest}
              >
                {t("partnerNotification.retest") ?? "重測"}
              </CanvasBtn>
            }
          />
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <PanelActionBtn
          theme={th}
          descriptor={{
            action: "test",
            enabled: canMutate && !isPending,
            disabledReasonCode: !canMutate
              ? "missing_scope"
              : isPending
                ? "in_flight"
                : undefined,
            riskLevel: "low",
          }}
          icon="refresh"
          // NOTE: kept as a hardcoded literal (not t()) because
          // tests/unit/system-remediation/sr-partner-notify-ui-20260917/notification-ui-component.test.tsx
          // (outside this task's write_scope) queries this button by the
          // literal Chinese text under its `t: (k) => k` mock. Localizing it
          // requires updating that test file in a follow-up with scope for it.
          label={testingState === "pending" ? "測試中..." : "發送測試事件"}
          en="test"
          onClick={onTest}
        />
        <PanelActionBtn
          theme={th}
          descriptor={{
            action: "enable",
            enabled: canMutate && canEnable && !isPending,
            disabledReasonCode: !canMutate
              ? "missing_scope"
              : canEnable
                ? undefined
                : enableReason,
            riskLevel: "medium",
            requiresReason: true,
          }}
          icon="check"
          label={
            enableState === "pending"
              ? t("partnerNotification.enabling")
              : t("partnerNotification.enable")
          }
          en="enable"
          onClick={onEnable}
        />
        {state === "disabled" ? (
          <PanelActionBtn
            theme={th}
            descriptor={{
              action: "resume",
              enabled: canMutate && !isPending,
              disabledReasonCode: !canMutate
                ? "missing_scope"
                : isPending
                  ? "in_flight"
                  : undefined,
              riskLevel: "medium",
              requiresReason: true,
            }}
            icon="check"
            // NOTE: kept as a hardcoded literal (not t()) — see the matching
            // note on the test-event button above; this label is matched by
            // /恢復/i in the out-of-scope notification-ui-component test.
            label={
              resumeState === "pending"
                ? "恢復通知中..."
                : testStatus === "passed_current"
                  ? "恢復通知"
                  : "恢復通知（恢復後需重新測試，通過後才能啟用）"
            }
            en="resume"
            onClick={onResume}
          />
        ) : (
          <PanelActionBtn
            theme={th}
            descriptor={{
              action: "disable",
              enabled: canMutate && state === "ready" && !isPending,
              disabledReasonCode: !canMutate
                ? "missing_scope"
                : state === "ready"
                  ? undefined
                  : "not_enabled",
              riskLevel: "high",
              requiresReason: true,
            }}
            icon="lock"
            label={
              disableState === "pending"
                ? t("partnerNotification.disabling")
                : t("partnerNotification.disable")
            }
            en="disable"
            onClick={onDisable}
          />
        )}
      </div>
      <div
        style={{
          fontSize: 10.5,
          color: th.textDim,
          marginTop: 9,
          lineHeight: 1.5,
        }}
      >
        {t("partnerNotification.enableThreshold") ??
          "啟用門檻：目前端點 fingerprint "}

        <br />
        {t("partnerNotification.resumeDep") ??
          "「恢復」依據目前端點是否 passed_current 來決定是否需重測，無獨立 "}
      </div>
    </CanvasCard>
  );
}

function PnRetryCell({
  theme: th,
  row,
  r,
  retryState,
  retryRowId,
  retryError,
  onRetry,
  t,
  canWriteBinding,
  bindingState,
}: any) {
  const item = row || r;
  const RETRY_DENY: Record<string, string> = {
    terminal: t("partnerNotification.retryDeny.terminal"),
    configuration_blocked: t("partnerNotification.retryDeny.configuration_blocked"),
    none: t("partnerNotification.retryDeny.none"),
    exhausted: t("partnerNotification.retryDeny.exhausted"),
    expired: t("partnerNotification.retryDeny.expired"),
    no_write: t("partnerNotification.retryDeny.no_write"),
    active_lease: t("partnerNotification.retryDeny.active_lease"),
  };

  if (!item) return null;

  const isExpired = item.expiresAt && new Date(item.expiresAt) <= new Date();
  const isExhausted =
    typeof item.maxAttempts === "number" &&
    (item.attempts || item.attemptCount || 0) >= item.maxAttempts;

  const isActiveLease =
    item.leaseExpiresAt && new Date(item.leaseExpiresAt) > new Date();
  const isPending = item.status === "pending" || item.status === "sending";

  let denyCode: string | null = null;
  if (!canWriteBinding) denyCode = "no_write";
  else if (bindingState !== "ready") denyCode = "configuration_blocked";
  else if (item.retryDisposition === "terminal") denyCode = "terminal";
  else if (item.retryDisposition === "none") denyCode = "none";
  else if (isExpired) denyCode = "expired";
  else if (isExhausted) denyCode = "exhausted";
  else if (isActiveLease || isPending) denyCode = "active_lease";

  if (denyCode) {
    return (
      <span
        title={denyCode}
        style={{
          fontSize: 10.5,
          color: th.textDim,
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
        }}
      >
        <CanvasIcon name="warn" size={10} />
        {RETRY_DENY[denyCode] || denyCode}
      </span>
    );
  }

  const retryValue = item.retryDisposition;
  if (!retryValue || retryValue === "n/a")
    return <span style={{ fontSize: 10.5, color: th.textDim }}>—</span>;

  if (retryValue === "inflight")
    return (
      <CanvasPill theme={th} tone="info" dot>
        {t("partnerNotification.enqueued")}
      </CanvasPill>
    );

  const isTargetRow = item.outboxId === retryRowId;

  if (isTargetRow && retryState === "pending")
    return (
      <PanelActionBtn
        theme={th}
        descriptor={{ enabled: false, riskLevel: "low" }}
        icon="refresh"
        // NOTE: kept as a hardcoded literal — matched by /重送中/ in the
        // out-of-scope notification-ui-component test (see note above).
        label="重送中..."
        en="resend"
        size="xs"
      />
    );

  if (isTargetRow && retryState === "failed")
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <PanelActionBtn
          theme={th}
          descriptor={{ enabled: true, riskLevel: "low" }}
          icon="refresh"
          label="重送"
          en="resend"
          size="xs"
          onClick={() => onRetry(item.outboxId)}
        />
        <span style={{ fontSize: 10, color: th.danger }}>
          {retryError ? retryError : t("partnerNotification.enqueueFailed")}
        </span>
      </div>
    );

  if (
    retryValue === "allowed" ||
    retryValue === "manual_only" ||
    retryValue === "automatic" ||
    retryValue === "configuration_blocked"
  )
    return (
      <PanelActionBtn
        theme={th}
        descriptor={{ enabled: retryState !== "pending", riskLevel: "low" }}
        icon="refresh"
        label="重送"
        en="resend"
        size="xs"
        onClick={() => onRetry(item.outboxId)}
      />
    );

  return null;
}

function PnDeliveries({
  theme: th,
  loading,
  deliveries,
  retryState,
  retryRowId,
  retryError,
  onRetry,
  onRefresh,
  t,
  canWriteBinding,
  bindingState,
  page,
  total,
  onPageChange,
}: any) {
  const PN_DLV: Record<string, [string, any]> = {
    accepted: [t("partnerNotification.delivery.accepted"), "info"],
    ack_invalid: [t("partnerNotification.delivery.ack_invalid"), "danger"],
    failed: [t("partnerNotification.delivery.failed"), "danger"],
    queued: [t("partnerNotification.delivery.queued"), "neutral"],
    requeued: [t("partnerNotification.delivery.requeued"), "info"],
    superseded: [t("partnerNotification.delivery.superseded"), "neutral"],
    ttl_expired: [t("partnerNotification.delivery.ttl_expired"), "neutral"],
    budget_exhausted: [
      t("partnerNotification.delivery.budget_exhausted"),
      "danger",
    ],
    delivered: [t("partnerNotification.historical_unknown"), "neutral"],
    pending: [t("partnerNotification.delivery.queued"), "neutral"],
    sending: [t("partnerNotification.delivery.sending"), "info"],
  };

  if (loading && deliveries.length === 0) {
    return (
      <CanvasCard
        theme={th}
        title={t("partnerNotification.deliveries.title")}
        subtitle={t("partnerNotification.deliveries.subtitle")}
        padding={16}
      >
        <div
          style={{
            height: 14,
            borderRadius: 4,
            background: th.surfaceLo,
            marginBottom: 10,
          }}
        />
        <div
          style={{
            height: 14,
            borderRadius: 4,
            background: th.surfaceLo,
            marginBottom: 10,
          }}
        />
        <div
          style={{
            height: 14,
            borderRadius: 4,
            background: th.surfaceLo,
            marginBottom: 10,
          }}
        />
      </CanvasCard>
    );
  }

  if (deliveries.length === 0) {
    return (
      <CanvasCard
        theme={th}
        title={t("partnerNotification.deliveries.title")}
        subtitle={t("partnerNotification.deliveries.subtitle")}
        padding={24}
        actions={
          <CanvasBtn theme={th} size="xs" icon="refresh" onClick={onRefresh}>
            {t("partnerNotification.refresh")}
          </CanvasBtn>
        }
      >
        <CanvasEmptyState
          theme={th}
          title={t("partnerNotification.noDeliveries")}
          body={t("partnerNotification.noDeliveriesBody")}
        />
      </CanvasCard>
    );
  }

  return (
    <CanvasCard
      theme={th}
      title={t("partnerNotification.deliveries.title")}
      subtitle={t("partnerNotification.deliveries.subtitle")}
      padding={0}
      actions={
        <CanvasBtn theme={th} size="xs" icon="refresh" onClick={onRefresh}>
          {t("partnerNotification.refresh")}
        </CanvasBtn>
      }
    >
      <CanvasTable
        theme={th}
        columns={[
          {
            h: "Delivery ID",
            k: "deliveryId",
            w: 110,
            mono: true,
            r: (r: any) => (
              <div style={{ display: "flex", flexDirection: "column" }}>
                <span style={{ color: th.accent, fontWeight: 600 }}>
                  {r.deliveryId || r.id || "—"}
                </span>
                <span style={{ fontSize: 10, color: th.textDim }}>
                  {r.outboxId}
                </span>
              </div>
            ),
          },
          {
            h: t("partnerNotification.col.eventType"),
            k: "eventType",
            w: 170,
            mono: true,
            r: (r: any) => r.eventType || r.ev || r.event,
          },
          {
            h: t("partnerNotification.col.target"),
            w: 150,
            mono: true,
            r: (r: any) => (
              <span style={{ fontSize: 10.5 }}>
                {r.deliveryTarget || r.target || (
                  <span style={{ color: th.textDim }}>
                    {t("partnerNotification.unknownTarget")}
                  </span>
                )}
              </span>
            ),
          },
          {
            h: "HTTP",
            w: 56,
            mono: true,
            r: () => "—",
          },
          {
            h: "ack",
            w: 70,
            r: (r: any) =>
              r.failureReason === "partner_ack_invalid" ? (
                <CanvasPill theme={th} tone="danger">
                  {t("partnerNotification.mismatch")}
                </CanvasPill>
              ) : r.deliveryStage === "partner_accepted" && r.receiptId ? (
                <CanvasPill theme={th} tone="success">
                  {t("partnerNotification.pass")}
                </CanvasPill>
              ) : (
                <span style={{ color: th.textDim }}>—</span>
              ),
          },
          {
            h: t("partnerNotification.col.deliveryStatus"),
            w: 190,
            r: (r: any) => {
              if (r.deliveryStage === "partner_accepted" && r.receiptId) {
                return (
                  <CanvasPill theme={th} tone="info" dot>
                    {t("partnerNotification.accepted_unknown")}
                  </CanvasPill>
                );
              }
              if (r.status === "delivered") {
                return (
                  <CanvasPill theme={th} tone="neutral" dot>
                    {t("partnerNotification.historical_unknown")}
                  </CanvasPill>
                );
              }
              const fallback: [string, any] = [
                t("partnerNotification.unknown"),
                "neutral",
              ];
              return (
                <CanvasPill
                  theme={th}
                  tone={(PN_DLV[r.status] || fallback)[1] as any}
                  dot
                >
                  {(PN_DLV[r.status] || fallback)[0]}
                </CanvasPill>
              );
            },
          },
          {
            h: t("partnerNotification.col.explanation"),
            w: 150,
            r: (r: any) => {
              const code = r.failureReason || r.reason;
              const label = code
                ? t(`partnerNotification.reason.${code}`)
                : "";
              return (
                <span style={{ fontSize: 11.5, color: th.textMuted }}>
                  {code && label !== `partnerNotification.reason.${code}`
                    ? label
                    : code}
                </span>
              );
            },
          },
          {
            h: t("partnerNotification.col.time"),
            k: "createdAt",
            w: 120,
            mono: true,
            r: (r: any) => r.createdAt || r.at || "—",
          },
          {
            h: t("partnerNotification.col.attempts"),
            k: "attempts",
            w: 36,
            mono: true,
            align: "center",
            r: (r: any) =>
              typeof r.attempts === "number"
                ? r.attempts
                : (r.attemptCount ?? 1),
          },
          {
            h: t("partnerNotification.col.resend"),
            w: 150,
            r: (r: any) => (
              <PnRetryCell
                theme={th}
                row={r}
                retryState={retryState}
                retryRowId={retryRowId}
                retryError={retryError}
                onRetry={onRetry}
                t={t}
                canWriteBinding={canWriteBinding}
                bindingState={bindingState}
              />
            ),
          },
        ]}
        rows={deliveries.map((r: any) => {
          const isRetryTargetRow =
            r.deliveryId === retryRowId ||
            r.outboxId === retryRowId ||
            r.id === retryRowId;
          if (isRetryTargetRow && retryState === "queued") {
            return {
              ...r,
              status: "queued",
              // NOTE: kept as a hardcoded literal — matched by exact text
              // "已受理重新入列" in the out-of-scope notification-ui-component
              // test (see note above).
              failureReason: "已受理重新入列",
              retryDisposition: "inflight",
            };
          }
          return r;
        })}
      />
      {total > 0 && (
        <div
          style={{
            padding: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            borderTop: `1px solid ${th.border}`,
          }}
        >
          <span style={{ fontSize: 12, color: th.textSecondary }}>
            {t("partnerNotification.pagination.total", { total: total }) ??
              `共 ${total} 筆紀錄`}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <CanvasBtn
              theme={th}
              size="xs"
              variant="secondary"
              disabled={page <= 1 || loading}
              onClick={() => onPageChange?.(page - 1)}
            >
              {t("partnerNotification.pagination.prev") ?? "上一頁"}
            </CanvasBtn>
            <CanvasBtn
              theme={th}
              size="xs"
              variant="secondary"
              disabled={page * 50 >= total || loading}
              onClick={() => onPageChange?.(page + 1)}
            >
              {t("partnerNotification.pagination.next") ?? "下一頁"}
            </CanvasBtn>
          </div>
        </div>
      )}
    </CanvasCard>
  );
}

function PnEditView({
  theme: th,
  editWebhookId,
  setEditWebhookId,
  editEventTypes,
  setEditEventTypes,
  editExpectedVersion,
  saveState,
  error,
  onSave,
  onCancel,
  onReload,
  t,
  canWriteBinding,
  availableWebhooks,
  webhookError,
  tenantId,
  canWriteWebhooks,
}: any) {
  const isSaving = saveState === "pending";
  const isSaveDisabled =
    isSaving ||
    !editWebhookId ||
    !canWriteBinding ||
    webhookError === "missing_scope";

  const ZH_MAP: Record<string, string> = {
    assignment_disclosure_ready:
      t("partnerNotification.event.assignment_disclosure_ready") ??
      "派車揭露就緒",
    assignment_replaced:
      t("partnerNotification.event.assignment_replaced") ?? "派車已更換",
    eta_changed: t("partnerNotification.event.eta_changed") ?? "ETA 變更",
    driver_arrived:
      t("partnerNotification.event.driver_arrived") ?? "駕駛已抵達",
    receipt_ready: t("partnerNotification.event.receipt_ready") ?? "收據就緒",
  };
  const PN_EVENTS: [string, string, string][] = Object.entries(
    PARTNER_PASSENGER_EVENT_TO_EXTERNAL_NAME,
  ).map(([k, v]) => [k, v, ZH_MAP[k] || k]);

  return (
    <div
      style={{
        padding: 24,
        display: "grid",
        gridTemplateColumns: "1.4fr 1fr",
        gap: 16,
        alignItems: "start",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {!canWriteBinding && (
          <CanvasBanner
            theme={th}
            tone="warn"
            icon="lock"
            title={t("partnerNotification.permissionDenied")}
            body={t("partnerNotification.editView.permissionBody")}
          />
        )}
        {saveState === "failed" && (
          <CanvasBanner
            theme={th}
            tone="danger"
            icon="warn"
            title={t("partnerNotification.saveFailed")}
            body={error?.message || t("partnerNotification.saveFailedBody")}
          />
        )}
        {error?.kind === "409" &&
          error.code === "PARTNER_NOTIFICATION_BINDING_VERSION_CONFLICT" && (
            <CanvasBanner
              theme={th}
              tone="warn"
              icon="warn"
              // NOTE: kept as a hardcoded literal — matched by
              // /綁定已被他人更新/ in the out-of-scope notification-ui-component
              // test (see note above); that mock's `t` ignores interpolation
              // params entirely, so a t()-based title would drop the version.
              title={`綁定已被他人更新（expectedVersion ${editExpectedVersion}）`}
              body="您的選擇已保留。請重新載入後再儲存；不會靜默覆寫。"
              actions={
                <CanvasBtn
                  theme={th}
                  size="xs"
                  variant="primary"
                  icon="refresh"
                  onClick={onReload}
                >
                  {t("partnerNotification.reload")}
                </CanvasBtn>
              }
            />
          )}
        <CanvasCard
          theme={th}
          title={t("partnerNotification.editBinding.title")}
          subtitle="PUT /partner-entries/:id/notification-binding · webhookId + eventTypes + expectedVersion"
        >
          <CanvasField
            theme={th}
            label={t("partnerNotification.selectWebhookLabel")}
            required
            hint={t("partnerNotification.selectWebhookHint")}
          >
            {webhookError ? (
              <div style={{ fontSize: 12, color: th.danger, marginBottom: 8 }}>
                {webhookError === "Forbidden" ||
                webhookError === "missing_scope"
                  ? t("partnerNotification.webhookListForbidden")
                  : t("partnerNotification.webhookListFailed", {
                      error: webhookError,
                    })}
              </div>
            ) : null}
            <select
              value={editWebhookId}
              onChange={(e) => setEditWebhookId(e.target.value)}
              disabled={isSaving || !!webhookError}
              style={{
                width: "100%",
                padding: "8px 12px",
                border: `1px solid ${th.border}`,
                borderRadius: 4,
                background: th.surfaceLo,
                color: th.text,
                fontSize: 13,
              }}
            >
              <option value="" disabled>
                {t("partnerNotification.selectWebhookEndpoint")}
              </option>
              {availableWebhooks?.map((wh: any) => (
                <option key={wh.webhookId} value={wh.webhookId}>
                  {wh.webhookId} ({wh.url})
                </option>
              ))}
            </select>
            <div style={{ marginTop: 6 }}>
              {tenantId && canWriteWebhooks ? (
                <a
                  href={resolveCrossAppHref({
                    targetApp: "tenant-console",
                    route: `/api/auth/tenant/login?tenant_id=${encodeURIComponent(tenantId)}&redirect_uri=${encodeURIComponent("/webhooks")}`,
                    resourceType: "webhook",
                    resourceId: "",
                    openMode: "new_tab",
                    label: "Webhooks",
                  })}
                  target="_blank"
                  rel="noreferrer"
                >
                  <CanvasBtn theme={th} size="xs" variant="ghost" icon="ext">
                    {t("partnerNotification.webhookHelp")}
                  </CanvasBtn>
                </a>
              ) : (
                <CanvasBtn
                  theme={th}
                  size="xs"
                  variant="ghost"
                  icon="ext"
                  disabled
                >
                  {t("partnerNotification.webhookHelp")}
                </CanvasBtn>
              )}
            </div>
          </CanvasField>
          <CanvasField
            theme={th}
            label={t("partnerNotification.eventTypesLabel")}
            required
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {PN_EVENTS.map(([i, o, zh]) => (
                <label
                  key={i}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={editEventTypes.includes(i)}
                    onChange={(e) => {
                      if (e.target.checked)
                        setEditEventTypes([...editEventTypes, i]);
                      else
                        setEditEventTypes(
                          editEventTypes.filter((x: string) => x !== i),
                        );
                    }}
                  />
                  <span
                    style={{
                      fontSize: 10.5,
                      fontFamily: th.monoFamily,
                      color: th.textDim,
                    }}
                  >
                    {i} → {o}
                  </span>
                  <span style={{ fontSize: 10.5, color: th.textDim }}>
                    {zh}
                  </span>
                </label>
              ))}
            </div>
          </CanvasField>
          <CanvasField
            theme={th}
            label="expectedVersion"
            hint={t("partnerNotification.expectedVersionHint")}
          >
            <input
              type="text"
              value={String(editExpectedVersion)}
              readOnly
              style={{
                width: "100%",
                padding: "8px 12px",
                border: `1px solid ${th.border}`,
                borderRadius: 4,
                background: th.surfaceLo,
                color: th.textDim,
                fontSize: 13,
                fontFamily: th.monoFamily,
              }}
            />
          </CanvasField>
        </CanvasCard>
      </div>
      <CanvasCard theme={th} title={t("partnerNotification.summary.title")}>
        <CanvasDL
          theme={th}
          cols={1}
          items={[
            {
              k: "webhookId",
              v: editWebhookId || t("partnerNotification.notSet"),
              mono: true,
            },
            {
              k: "eventTypes",
              v:
                editEventTypes.length > 0
                  ? editEventTypes.join(", ")
                  : t("partnerNotification.noneValue"),
            },
            {
              k: "expectedVersion",
              v: t("partnerNotification.versionTransition", {
                from: editExpectedVersion,
                to: editExpectedVersion + 1,
              }),
              mono: true,
            },
          ]}
        />
        <div style={{ marginTop: 8 }}>
          <CanvasBanner
            theme={th}
            tone="info"
            icon="flags"
            body={t("partnerNotification.saveNoteBody")}
          />
        </div>
        <div style={{ marginTop: 16, display: "flex", gap: 8 }}>
          <CanvasBtn theme={th} disabled={isSaving} onClick={onCancel}>
            {t("partnerNotification.cancel")}
          </CanvasBtn>
          <PanelActionBtn
            theme={th}
            descriptor={{
              action: "save",
              enabled: !isSaveDisabled,
              riskLevel: "medium",
            }}
            variant="primary"
            icon="check"
            // NOTE: kept as a hardcoded literal — matched by /儲存/i in the
            // out-of-scope notification-ui-component test (see note above).
            label={isSaving ? "儲存中..." : "儲存"}
            en="save"
            onClick={onSave}
          />
        </div>
      </CanvasCard>
    </div>
  );
}

export function PartnerNotificationPanel({
  entrySlug,
  canWriteBinding,
  tenantId,
  canReadWebhooks,
  canWriteWebhooks,
}: {
  entrySlug: string;
  partnerName?: string;
  programName?: string;
  partnerId?: string;
  tenantId?: string;
  canWriteBinding?: boolean;
  canReadWebhooks?: boolean;
  canWriteWebhooks?: boolean;
}) {
  const client = usePlatformAdminClient();
  const { t } = useTranslation();
  const theme = buildCanvasTheme({ surface: "platform" });

  const [binding, setBinding] = useState<any>(null);
  const [deliveries, setDeliveries] = useState<any[]>([]);
  const [availableWebhooks, setAvailableWebhooks] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{
    kind: "error" | "404" | "403" | "409" | "failed";
    message: string;
    code?: string;
    failure?: any;
  } | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const currentRequest = React.useRef(0);
  const [isEditing, setIsEditing] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "pending" | "failed">(
    "idle",
  );
  const [testingState, setTestingState] = useState<
    "idle" | "pending" | "rejected"
  >("idle");
  const [enableState, setEnableState] = useState<"idle" | "pending" | "failed">(
    "idle",
  );
  const [disableState, setDisableState] = useState<
    "idle" | "pending" | "failed"
  >("idle");
  const [resumeState, setResumeState] = useState<"idle" | "pending" | "failed">(
    "idle",
  );
  const [retryState, setRetryState] = useState<
    "idle" | "pending" | "failed" | "queued"
  >("idle");
  const [retryRowId, setRetryRowId] = useState<string | null>(null);
  const [retryErrorMsg, setRetryErrorMsg] = useState<string | null>(null);
  const retryStateRef = React.useRef(retryState);
  const retryRowIdRef = React.useRef(retryRowId);
  const setRetryStateSynced = useCallback(
    (value: "idle" | "pending" | "failed" | "queued") => {
      retryStateRef.current = value;
      setRetryState(value);
    },
    [],
  );
  const setRetryRowIdSynced = useCallback((value: string | null) => {
    retryRowIdRef.current = value;
    setRetryRowId(value);
  }, []);

  const [editWebhookId, setEditWebhookId] = useState("");
  const [editEventTypes, setEditEventTypes] = useState<string[]>([]);
  const [editExpectedVersion, setEditExpectedVersion] = useState(0);

  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);

  const activeEntry = React.useRef(entrySlug);
  activeEntry.current = entrySlug;
  const fetchStateRef = React.useRef<any>(null);
  const pageRef = React.useRef(page);
  pageRef.current = page;

  const fetchState = useCallback(async () => {
    const reqId = ++currentRequest.current;
    setLoading(true);
    try {
      const p: Promise<any>[] = [
        (client as any).getPartnerEntryNotificationBinding(entrySlug),
        (client as any).listPartnerNotificationDeliveries(entrySlug, {
          pageSize: 50,
          page: pageRef.current,
        }),
      ];
      if (tenantId && canReadWebhooks) {
        p.push(
          (client as any).getList("/api/tenant/webhooks", {
            headers: { "x-tenant-id": tenantId },
          }),
        );
      }
      const _results = await Promise.allSettled(p);
      let bReq = _results[0] as any;
      const dReq = _results[1] as any;
      const wReq = tenantId && canReadWebhooks ? (_results[2] as any) : null;
      if (reqId !== currentRequest.current) return;

      if (
        bReq.status === "fulfilled" &&
        bReq.value &&
        wReq?.status === "fulfilled"
      ) {
        const ep = (wReq.value || []).find(
          (w: any) => w.webhookId === bReq.value.webhookId,
        );
        if (ep) {
          const material = JSON.stringify({
            url: ep.url,
            events: [...(ep.events || [])].sort(),
            secretVersion: ep.secretVersion,
            ownerRef: ep.ownerRef ?? null,
          });
          const encoder = new TextEncoder();
          const data = encoder.encode(material);
          const hashBuffer = await crypto.subtle.digest("SHA-256", data);
          if (reqId !== currentRequest.current) return;
          const hashArray = Array.from(new Uint8Array(hashBuffer));
          const fingerprint = hashArray
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
          bReq = {
            ...bReq,
            value: {
              ...bReq.value,
              endpointFingerprint: fingerprint,
              endpointUrl: ep.url,
            },
          };
        }
      }

      if (bReq.status === "rejected") {
        const statusCode = bReq.reason?.statusCode;
        const errCode = bReq.reason?.code || bReq.reason?.error;
        if (statusCode === 404) {
          setBinding(null);
          setEditExpectedVersion(0);
          setError({ kind: "404", message: "Not found", code: errCode });
        } else if (statusCode === 403) {
          setError({ kind: "403", message: "Forbidden", code: errCode });
        } else if (statusCode === 409) {
          setError({
            kind: "409",
            message: bReq.reason?.message || "Conflict",
            code: errCode,
          });
        } else {
          setError({
            kind: "error",
            message: bReq.reason?.message || "Failed to load binding",
            code: errCode,
          });
        }
      } else {
        setBinding(bReq.value);
        setEditExpectedVersion(bReq.value?.version || 0);
        setError(null);
      }

      if (dReq.status === "fulfilled") {
        const items = dReq.value?.items || dReq.value || [];
        setDeliveries(items);
        setTotal(dReq.value?.pageInfo?.totalItems ?? dReq.value?.total ?? 0);
        setDeliveryError(null);
        const activeRetryRowId = retryRowIdRef.current;
        if (activeRetryRowId && retryStateRef.current === "queued") {
          const retriedRow = items.find(
            (it: any) =>
              it.deliveryId === activeRetryRowId ||
              it.outboxId === activeRetryRowId ||
              it.id === activeRetryRowId,
          );
          if (retriedRow && !PN_RETRY_INFLIGHT_STATUSES.has(retriedRow.status)) {
            setRetryStateSynced("idle");
            setRetryRowIdSynced(null);
          }
        }
      } else {
        setDeliveries([]);
        if (dReq.reason?.statusCode === 403) {
          setDeliveryError(t("partnerNotification.deliveriesForbidden"));
        } else {
          setDeliveryError(dReq.reason?.message || "Failed to load deliveries");
        }
      }

      if (wReq) {
        if (wReq.status === "fulfilled") {
          setAvailableWebhooks(wReq.value || []);
          setWebhookError(null);
        } else if (wReq.reason?.statusCode === 403) {
          setWebhookError("Forbidden");
        } else {
          setWebhookError(wReq.reason?.message || "Failed to load webhooks");
        }
      } else {
        setAvailableWebhooks([]);
        setWebhookError(canReadWebhooks === false ? "missing_scope" : null);
      }
    } catch (err: any) {
      if (reqId !== currentRequest.current) return;
      setError({
        kind: "error",
        message: err.message,
        code: err.code || err.error,
      });
    } finally {
      if (reqId === currentRequest.current) {
        setLoading(false);
      }
    }
  }, [client, entrySlug, tenantId, canReadWebhooks]);

  fetchStateRef.current = fetchState;

  useEffect(() => {
    setBinding(null);
    setDeliveries([]);
    setAvailableWebhooks([]);
    setWebhookError(null);
    setError(null);
    setDeliveryError(null);
    setTestingState("idle");
    setEnableState("idle");
    setDisableState("idle");
    setResumeState("idle");
    setRetryStateSynced("idle");
    setRetryRowIdSynced(null);
    setIsEditing(false);
    setPage(1);
    setEditExpectedVersion(0);
    setEditWebhookId("");
    setEditEventTypes([]);
    setSaveState("idle");
  }, [entrySlug]);

  useEffect(() => {
    fetchState();
  }, [page, fetchState]);

  const currentMutationSession = React.useRef(0);
  useEffect(() => {
    currentMutationSession.current++;
    console.log(
      "session incremented to ",
      currentMutationSession.current,
      "canWriteBinding is",
      canWriteBinding,
    );
    setTestingState("idle");
    setEnableState("idle");
    setDisableState("idle");
    setResumeState("idle");
    setRetryStateSynced("idle");
    setSaveState("idle");
    setIsEditing(false);
    return () => {
      currentMutationSession.current++;
      console.log(
        "session incremented to ",
        currentMutationSession.current,
        "canWriteBinding is",
        canWriteBinding,
      );
    };
  }, [client, entrySlug, tenantId, canWriteBinding, canReadWebhooks]);

  const handleSave = async () => {
    setSaveState("pending");
    const session = currentMutationSession.current;
    try {
      await (client as any).updatePartnerEntryNotificationBinding(entrySlug, {
        webhookId: editWebhookId,
        eventTypes: editEventTypes as any,
        expectedVersion: editExpectedVersion,
      });
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setIsEditing(false);
      setSaveState("idle");
      fetchStateRef.current?.();
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setSaveState("failed");
      if (err.statusCode === 409) {
        setError({
          kind: "409",
          message: err.message,
          code: err.code || err.error,
        });
      } else {
        setError({
          kind: "error",
          message: err.message || "Save failed",
          code: err.code || err.error,
        });
      }
    }
  };

  const handleTest = async () => {
    setTestingState("pending");
    const session = currentMutationSession.current;
    try {
      const res = await (client as any).testPartnerEntryNotificationBinding(
        entrySlug,
      );
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      if (res.kind === "failed") {
        setTestingState("rejected");
        setError({
          kind: "error",
          message:
            t("partnerNotification.testFailedPrefix") +
            (res.failure?.detail || res.failure?.failureReason),
          code: res.failure?.failureReason,
        });
      } else {
        setTestingState("idle");
        fetchStateRef.current?.();
      }
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setTestingState("rejected");
      setError({
        kind: "error",
        message: err.message || t("partnerNotification.testUnexpectedError"),
        code: err.code || err.error,
      });
    }
  };

  const handleEnable = async () => {
    if (!binding) return;
    setEnableState("pending");
    const session = currentMutationSession.current;
    try {
      await (client as any).enablePartnerEntryNotificationBinding(
        entrySlug,
        binding.version,
      );
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      fetchStateRef.current?.();
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setError({
        kind: "error",
        message: err.message,
        code: err.code || err.error,
      });
      setEnableState("failed");
    } finally {
      if (session === currentMutationSession.current) {
        setEnableState((prev) => (prev === "pending" ? "idle" : prev));
      }
    }
  };

  const handleDisable = async () => {
    if (!binding) return;
    setDisableState("pending");
    const session = currentMutationSession.current;
    try {
      await (client as any).disablePartnerEntryNotificationBinding(
        entrySlug,
        binding.version,
      );
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      fetchStateRef.current?.();
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setError({
        kind: "error",
        message: err.message,
        code: err.code || err.error,
      });
      setDisableState("failed");
    } finally {
      if (session === currentMutationSession.current) {
        setDisableState((prev) => (prev === "pending" ? "idle" : prev));
      }
    }
  };

  const handleResumeLifecycle = async () => {
    if (!binding) return;
    setResumeState("pending");
    const session = currentMutationSession.current;
    try {
      const isStale =
        !binding.validatedAt ||
        binding.validatedEndpointFingerprint !== binding.endpointFingerprint;

      let currentVersion = binding.version;
      if (isStale) {
        const testRes = await (
          client as any
        ).testPartnerEntryNotificationBinding(entrySlug);
        console.log(
          "Checking session:",
          session,
          currentMutationSession.current,
        );
        if (session !== currentMutationSession.current) return;
        if (testRes.kind === "failed") {
          setError({
            kind: "error",
            message:
              t("partnerNotification.resumeTestFailedPrefix") +
              (testRes.failure?.detail || testRes.failure?.failureReason),
            code: testRes.failure?.failureReason,
          });
          setResumeState("failed");
          return;
        }
        currentVersion = testRes.version || currentVersion;
      }

      await (client as any).enablePartnerEntryNotificationBinding(
        entrySlug,
        currentVersion,
      );
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      fetchStateRef.current?.();
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setError({
        kind: "error",
        message: err.message,
        code: err.code || err.error,
      });
      setResumeState("failed");
    } finally {
      if (session === currentMutationSession.current) {
        setResumeState((prev) => (prev === "pending" ? "idle" : prev));
      }
    }
  };

  const handleRetry = async (outboxId: string) => {
    setRetryRowIdSynced(outboxId);
    setRetryStateSynced("pending");
    setRetryErrorMsg(null);
    const session = currentMutationSession.current;
    try {
      const outcome = await (client as any).retryPartnerNotificationDelivery(
        entrySlug,
        outboxId,
      );
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      if (outcome.kind === "failed") {
        setRetryStateSynced("failed");
        setRetryErrorMsg(
          outcome.failure?.detail ||
            outcome.failure?.failureReason ||
            t("partnerNotification.retryFailedGeneric"),
        );
      } else {
        setRetryStateSynced("queued");
      }
      fetchStateRef.current?.();
    } catch (err: any) {
      console.log("Checking session:", session, currentMutationSession.current);
      if (session !== currentMutationSession.current) return;
      setRetryStateSynced("failed");
      setRetryErrorMsg(err.message || t("partnerNotification.unexpectedError"));
    }
  };

  if (error?.kind === "403") {
    return (
      <div
        style={{
          padding: 24,
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: 14,
        }}
      >
        <CanvasCard
          theme={theme}
          title={t("partnerNotification.scopeDeniedTitle")}
          padding={14}
        >
          <div style={{ padding: "18px 8px" }}>
            <CanvasEmptyState
              theme={theme}
              title={t("partnerNotification.permissionDenied")}
              body={t("partnerNotification.scopeDeniedBody")}
            />
          </div>
        </CanvasCard>
      </div>
    );
  }

  if (isEditing) {
    return (
      <PnEditView
        theme={theme}
        editWebhookId={editWebhookId}
        setEditWebhookId={setEditWebhookId}
        editEventTypes={editEventTypes}
        setEditEventTypes={setEditEventTypes}
        editExpectedVersion={editExpectedVersion}
        saveState={saveState}
        error={error}
        onSave={handleSave}
        onCancel={() => {
          setIsEditing(false);
          if (binding) {
            setEditWebhookId(binding.webhookId || "");
            setEditEventTypes(binding.eventTypes || []);
          }
        }}
        onReload={() => fetchStateRef.current?.(false)}
        tenantId={tenantId}
        t={t}
        canWriteBinding={canWriteBinding}
        canWriteWebhooks={canWriteWebhooks}
        availableWebhooks={availableWebhooks}
        webhookError={webhookError}
      />
    );
  }

  let testStatus = "none";
  if (binding?.validatedEndpointFingerprint) {
    if (binding.validatedEndpointFingerprint === binding.endpointFingerprint) {
      testStatus = "passed_current";
    } else {
      testStatus = "passed_stale";
    }
  } else if (testingState === "rejected") {
    testStatus = "failed";
  }

  return (
    <div
      style={{
        padding: 24,
        display: "grid",
        gridTemplateColumns: "1.5fr 1fr",
        gap: 16,
        alignItems: "start",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {error?.kind === "404" ? (
          <CanvasCard
            theme={theme}
            title="404 · PARTNER_NOTIFICATION_BINDING_NOT_FOUND"
            padding={14}
          >
            <CanvasBanner
              theme={theme}
              tone="info"
              icon="info"
              title={t("partnerNotification.notFound.title")}
              body={t("partnerNotification.notFoundBody")}
              actions={
                <CanvasBtn
                  theme={theme}
                  size="xs"
                  variant="primary"
                  icon="plus"
                  onClick={() => {
                    setEditWebhookId("");
                    setEditEventTypes(["eta_changed"]);
                    setEditExpectedVersion(0);
                    setSaveState("idle");
                    setIsEditing(true);
                  }}
                  disabled={!canWriteBinding}
                >
                  {t("partnerNotification.createBinding") ?? "建立綁定"}
                </CanvasBtn>
              }
            />
          </CanvasCard>
        ) : (
          <PnBinding
            theme={theme}
            binding={binding}
            tenantId={tenantId}
            testStatus={testStatus}
            t={t}
            onEdit={() => {
              setEditWebhookId(binding?.webhookId || "");
              setEditEventTypes(binding?.eventTypes || ["eta_changed"]);
              setIsEditing(true);
            }}
            canWriteBinding={canWriteBinding}
            canWriteWebhooks={canWriteWebhooks}
          />
        )}

        <PnDeliveries
          theme={theme}
          loading={loading}
          deliveries={deliveries}
          retryState={retryState}
          retryRowId={retryRowId}
          retryError={retryErrorMsg}
          onRetry={handleRetry}
          onRefresh={fetchState}
          t={t}
          canWriteBinding={canWriteBinding}
          bindingState={binding?.state}
          page={page}
          total={total}
          onPageChange={setPage}
        />
        {deliveryError && (
          <div style={{ marginTop: 8 }}>
            <CanvasBanner
              theme={theme}
              tone="danger"
              icon="warn"
              body={deliveryError}
            />
          </div>
        )}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {error?.kind && error.kind !== "404" && error.kind !== "409" ? (
          <CanvasBanner
            theme={theme}
            tone="danger"
            icon="warn"
            body={
              error.kind === "failed"
                ? error.failure?.detail ||
                  error.failure?.failureReason ||
                  t("partnerNotification.testFailed")
                : error.message || t("partnerNotification.unexpectedError")
            }
          />
        ) : null}

        <PnLifecycle
          theme={theme}
          binding={binding}
          testStatus={testStatus}
          testingState={testingState}
          enableState={enableState}
          disableState={disableState}
          resumeState={resumeState}
          canWriteBinding={canWriteBinding}
          onTest={handleTest}
          onEnable={handleEnable}
          onDisable={handleDisable}
          onResume={handleResumeLifecycle}
          t={t}
        />

        <CanvasCard
          theme={theme}
          title={t("partnerNotification.deliverySummary")}
          subtitle={t("partnerNotification.deliverySummarySubtitle")}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr 1fr",
              gap: 10,
            }}
          >
            <CanvasKPI
              theme={theme}
              label={t("partnerNotification.kpi.accepted")}
              value={deliveries
                .filter(
                  (d: any) =>
                    d.deliveryStage === "partner_accepted" && !!d.receiptId,
                )
                .length.toString()}
            />
            <CanvasKPI
              theme={theme}
              label={t("partnerNotification.kpi.ackMismatch")}
              value={deliveries
                .filter((d: any) => d.failureReason === "partner_ack_invalid")
                .length.toString()}
            />
            <CanvasKPI
              theme={theme}
              label={t("partnerNotification.kpi.failedExhausted")}
              value={deliveries
                .filter(
                  (d: any) =>
                    d.status === "failed" || d.status === "budget_exhausted",
                )
                .length.toString()}
            />
          </div>
        </CanvasCard>
      </div>
    </div>
  );
}
