"use client";

import { useState } from "react";
import type { ResourceActionDescriptor } from "@drts/contracts";
import { ApiClientError } from "@drts/api-client";
import {
  CanvasBtn as Btn,
  CanvasCard as Card,
  buildCanvasTheme,
} from "@drts/ui-web";
import { useDispatchRefresh } from "../../../components/dispatch-auto-refresh";
import { getOpsClient } from "../../../lib/api-client";
import { t, type Locale } from "../../../lib/translations";

const theme = buildCanvasTheme({
  surface: "ops",
  dark: true,
  density: "compact",
});

const WRITE_ACTION_KINDS = new Set([
  "cancel",
  "redispatch",
  "fare_override",
  "resolve_no_supply",
  "resolve_hold",
  "request_exception_override",
  "approve_exception_override",
  "reject_exception_override",
]);

function labelFor(action: string, locale: Locale): string {
  switch (action) {
    case "cancel":
      return t("dispatch.action.cancelOrder", locale);
    case "redispatch":
      return t("dispatch.action.redispatch", locale);
    case "fare_override":
      return t("dispatch.action.requestFareOverride", locale);
    case "resolve_no_supply":
      return t("dispatch.action.resolveNoSupply", locale);
    case "resolve_hold":
      return t("dispatch.action.resolveHold", locale);
    case "request_exception_override":
      return t("dispatch.action.requestOverride", locale);
    case "approve_exception_override":
      return t("dispatch.action.approveOverride", locale);
    case "reject_exception_override":
      return t("dispatch.action.rejectOverride", locale);
    default:
      return action;
  }
}

type RowState = {
  busy?: boolean;
  success?: boolean;
  error?: string | undefined;
  reason: string;
  currency: string;
  amountMinor: string;
  resolution: string;
  idempotencyKey?: string | undefined;
};

function defaultRowState(action: string): RowState {
  return {
    reason: "",
    currency: "TWD",
    amountMinor: "",
    resolution:
      action === "resolve_no_supply" ? "retry_dispatch" : "release_to_dispatch",
  };
}

export function OwnedOrderWriteActions({
  orderId,
  actions,
  locale,
  focusAction,
}: {
  orderId: string;
  actions: ResourceActionDescriptor[];
  locale: Locale;
  focusAction?: string | undefined;
}) {
  const refresh = useDispatchRefresh();
  const writeActions = actions.filter((action) =>
    WRITE_ACTION_KINDS.has(action.action),
  );
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [expanded, setExpanded] = useState<string | null>(
    focusAction &&
      writeActions.some(
        (action) => action.action === focusAction && action.enabled,
      )
      ? focusAction
      : null,
  );

  if (writeActions.length === 0) {
    return null;
  }

  function rowFor(action: string): RowState {
    return rows[action] ?? defaultRowState(action);
  }

  function updateRow(action: string, patch: Partial<RowState>) {
    setRows((prev) => ({
      ...prev,
      [action]: { ...(prev[action] ?? defaultRowState(action)), ...patch },
    }));
  }

  async function submit(action: ResourceActionDescriptor) {
    if (!action.enabled) {
      return;
    }
    const row = rowFor(action.action);
    updateRow(action.action, {
      busy: true,
      error: undefined,
      success: false,
    });
    const endMutation = refresh.beginMutation();
    try {
      const client = getOpsClient();
      switch (action.action) {
        case "cancel":
          await client.cancelOrder(orderId, {
            ...(row.reason.trim() ? { reason: row.reason.trim() } : {}),
          });
          break;
        case "redispatch": {
          const idempotencyKey = row.idempotencyKey ?? crypto.randomUUID();
          if (!row.idempotencyKey) {
            updateRow(action.action, { idempotencyKey });
          }
          await client.redispatchOrder(orderId, "operator_redispatch", {
            ...(row.reason.trim() ? { reasonNote: row.reason.trim() } : {}),
            idempotencyKey,
          });
          break;
        }
        case "fare_override": {
          const trimmedAmount = row.amountMinor.trim();
          const amountMinor = Number(trimmedAmount);
          if (
            !row.reason.trim() ||
            trimmedAmount === "" ||
            !Number.isInteger(amountMinor) ||
            amountMinor <= 0
          ) {
            throw new Error(t("dispatch.writeAction.validationError", locale));
          }
          await client.applyManualFareOverride(orderId, {
            fare: { currency: row.currency.trim() || "TWD", amountMinor },
            reason: row.reason.trim(),
            traceId: crypto.randomUUID(),
          });
          break;
        }
        case "resolve_no_supply":
          await client.resolveNoSupply(
            orderId,
            row.resolution as "retry_dispatch" | "cancel_with_notification",
          );
          break;
        case "resolve_hold":
          if (!row.reason.trim()) {
            throw new Error(t("dispatch.writeAction.validationError", locale));
          }
          await client.resolveExceptionHold(orderId, {
            resolution: row.resolution as
              | "release_to_dispatch"
              | "cancel_order",
            reason: row.reason.trim(),
            traceId: crypto.randomUUID(),
          });
          break;
        case "request_exception_override":
          if (!row.reason.trim()) {
            throw new Error(t("dispatch.writeAction.validationError", locale));
          }
          await client.requestExceptionOverride(orderId, {
            overrideType: row.resolution as
              | "release_to_dispatch"
              | "cancel_order",
            reason: row.reason.trim(),
          });
          break;
        case "approve_exception_override":
          if (!row.reason.trim()) {
            throw new Error(t("dispatch.writeAction.validationError", locale));
          }
          await client.approveExceptionOverride(orderId, {
            approvalNote: row.reason.trim(),
          });
          break;
        case "reject_exception_override":
          if (!row.reason.trim()) {
            throw new Error(t("dispatch.writeAction.validationError", locale));
          }
          await client.rejectExceptionOverride(orderId, {
            rejectionReason: row.reason.trim(),
          });
          break;
        default:
          break;
      }
      updateRow(action.action, { busy: false, success: true });
      refresh.refresh();
    } catch (cause) {
      updateRow(action.action, {
        busy: false,
        success: false,
        error:
          cause instanceof ApiClientError
            ? cause.apiMessage
            : cause instanceof Error
              ? cause.message
              : String(cause),
      });
    } finally {
      endMutation();
    }
  }

  return (
    <Card theme={theme} title={t("dispatch.writeAction.sectionTitle", locale)}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {writeActions.map((action) => {
          const row = rowFor(action.action);
          const isOpen = expanded === action.action;
          const label = labelFor(action.action, locale);
          return (
            <div
              key={action.action}
              data-drt-write-action={action.action}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "10px 12px",
                borderRadius: 10,
                background: theme.surfaceLo,
                border: `1px solid ${theme.border}`,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <span
                  style={{ fontSize: 12.5, fontWeight: 600, color: theme.text }}
                >
                  {label}
                </span>
                <Btn
                  theme={theme}
                  variant={
                    action.riskLevel === "high" ? "secondary" : "primary"
                  }
                  danger={action.riskLevel === "high"}
                  size="sm"
                  disabled={!action.enabled}
                  data-drt-operation={`ops-dispatch-${action.action}`}
                  onClick={() =>
                    setExpanded((current) =>
                      current === action.action ? null : action.action,
                    )
                  }
                >
                  {isOpen ? t("common.cancel", locale) : label}
                </Btn>
              </div>
              {!action.enabled && action.disabledReasonCode ? (
                <span style={{ fontSize: 11, color: theme.textMuted }}>
                  {action.disabledReasonCode}
                </span>
              ) : null}
              {isOpen ? (
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 6 }}
                >
                  {action.action === "fare_override" ? (
                    <>
                      <label>
                        {t("dispatch.writeAction.currency", locale)}
                        <input
                          data-drt-write-action-currency
                          value={row.currency}
                          disabled={row.busy}
                          onChange={(event) =>
                            updateRow(action.action, {
                              currency: event.target.value,
                            })
                          }
                        />
                      </label>
                      <label>
                        {t("dispatch.writeAction.fareAmount", locale)}
                        <input
                          data-drt-write-action-amount
                          type="number"
                          value={row.amountMinor}
                          disabled={row.busy}
                          onChange={(event) =>
                            updateRow(action.action, {
                              amountMinor: event.target.value,
                            })
                          }
                        />
                      </label>
                    </>
                  ) : null}
                  {action.action === "resolve_no_supply" ? (
                    <label>
                      {t("dispatch.writeAction.resolution", locale)}
                      <select
                        data-drt-write-action-resolution
                        value={row.resolution}
                        disabled={row.busy}
                        onChange={(event) =>
                          updateRow(action.action, {
                            resolution: event.target.value,
                          })
                        }
                      >
                        <option value="retry_dispatch">
                          {t(
                            "dispatch.writeAction.resolutionRetryDispatch",
                            locale,
                          )}
                        </option>
                        <option value="cancel_with_notification">
                          {t(
                            "dispatch.writeAction.resolutionCancelWithNotification",
                            locale,
                          )}
                        </option>
                      </select>
                    </label>
                  ) : null}
                  {action.action === "resolve_hold" ||
                  action.action === "request_exception_override" ? (
                    <label>
                      {t("dispatch.writeAction.resolution", locale)}
                      <select
                        data-drt-write-action-resolution
                        value={row.resolution}
                        disabled={row.busy}
                        onChange={(event) =>
                          updateRow(action.action, {
                            resolution: event.target.value,
                          })
                        }
                      >
                        <option value="release_to_dispatch">
                          {t(
                            "dispatch.writeAction.resolutionReleaseToDispatch",
                            locale,
                          )}
                        </option>
                        <option value="cancel_order">
                          {t("dispatch.action.cancelOrder", locale)}
                        </option>
                      </select>
                    </label>
                  ) : null}
                  {action.action !== "resolve_no_supply" ? (
                    <label>
                      {action.action === "approve_exception_override"
                        ? t("dispatch.writeAction.approvalNote", locale)
                        : action.action === "reject_exception_override"
                          ? t("dispatch.writeAction.rejectionReason", locale)
                          : t("dispatch.writeAction.reason", locale)}
                      <input
                        data-drt-write-action-reason
                        value={row.reason}
                        disabled={row.busy}
                        onChange={(event) =>
                          updateRow(action.action, {
                            reason: event.target.value,
                            ...(action.action === "redispatch"
                              ? { idempotencyKey: undefined }
                              : {}),
                          })
                        }
                      />
                    </label>
                  ) : null}
                  <Btn
                    theme={theme}
                    variant="primary"
                    size="sm"
                    disabled={row.busy === true || !action.enabled}
                    data-drt-operation={`ops-dispatch-${action.action}-submit`}
                    onClick={() => void submit(action)}
                  >
                    {row.busy
                      ? t("avFallback.actions.pending", locale)
                      : t("dispatch.writeAction.submit", locale)}
                  </Btn>
                </div>
              ) : null}
              {row.success ? (
                <span
                  role="status"
                  style={{ fontSize: 11, color: theme.success }}
                >
                  {t("dispatch.writeAction.success", locale)}
                </span>
              ) : null}
              {row.error ? (
                <span
                  role="alert"
                  style={{ fontSize: 11, color: theme.danger }}
                >
                  {row.error}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
