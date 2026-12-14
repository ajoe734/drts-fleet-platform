import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type {
  PassengerPaymentMethod,
  PaymentMethodResponse,
} from "@drts/contracts";
import {
  PassengerApiError,
  type PassengerPaymentClient,
  type PassengerPaymentFieldsAvailability,
  paymentMethodExpired,
  paymentMethodLabel,
} from "@drts/passenger-client";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";

/** The App adapter opens the existing provider action; return is not payment proof. */
export type NativePaymentBrowserAvailability =
  | { status: "unavailable" }
  | {
      status: "ready";
      kind: "hosted" | "synthetic";
      port: {
        openAction(url: string): Promise<{ type: "returned" | "cancelled" }>;
      };
    };
export interface NativePaymentPendingBindIntent {
  beforeIds: string[];
  expectedId?: string;
  manualConfirmOnly?: boolean;
  bindId?: string;
}
export interface NativePaymentPendingBindPort {
  read(): Promise<NativePaymentPendingBindIntent | null>;
  write(intent: {
    beforeIds: string[];
    expectedId?: string;
    manualConfirmOnly?: boolean;
  }): Promise<string | void>;
  update?(
    bindId: string,
    intent: {
      beforeIds: string[];
      expectedId?: string;
      manualConfirmOnly?: boolean;
    },
  ): Promise<void>;
  clear(options?: {
    bindId?: string;
    allowInvalidate?: boolean;
  }): Promise<void>;
  peek?(): NativePaymentPendingBindIntent | null | undefined;
  isActive?(): boolean;
}
export interface NativePaymentMethodsScreenProps {
  client: PassengerPaymentClient;
  fields: PassengerPaymentFieldsAvailability;
  hostedFieldsView?: React.ReactNode;
  browser: NativePaymentBrowserAvailability;
  pendingBind?: NativePaymentPendingBindPort;
  onSupport(): void | Promise<void>;
}
type Intent =
  | {
      kind: "bind";
      beforeIds: string[];
      expectedId?: string;
      manualConfirmOnly?: boolean;
      bindId?: string;
    }
  | { kind: "default" | "remove"; targetId: string };
interface Outstanding {
  intent: Intent;
  phase: "pending" | "action_required";
  actionUrl?: string;
  restored?: boolean;
}

function Button({
  id,
  label,
  disabled = false,
  onPress,
}: {
  id: string;
  label: string;
  disabled?: boolean;
  onPress(): void | Promise<void>;
}) {
  return (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, disabled ? styles.disabled : null]}
    >
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}
const DEFINITE_BIND_FAILURE_CODES = new Set([
  "card_declined",
  "card_limit_exceeded",
  "invalid_credential",
  "invalid_payment_credential",
  "validation_error",
]);
function isDefiniteBindFailure(reason: unknown): boolean {
  if (!(reason instanceof PassengerApiError)) return false;
  const code = reason.code.toLowerCase();
  if (code === "invalid_payment_credential") return true;
  return (
    reason.status >= 400 &&
    reason.status < 500 &&
    DEFINITE_BIND_FAILURE_CODES.has(code)
  );
}
function failureMessage(reason: unknown): string {
  if (reason instanceof PassengerApiError) {
    const code = reason.code.toLowerCase();
    if (code === "card_declined" && reason.status >= 400 && reason.status < 500)
      return "卡片綁定未完成，請確認卡片或改用其他付款方式。";
    if (
      code === "card_limit_exceeded" &&
      reason.status >= 400 &&
      reason.status < 500
    )
      return "已達付款方式綁定上限，請先移除既有卡片後再新增。";
    if (
      code === "invalid_credential" &&
      reason.status >= 400 &&
      reason.status < 500
    )
      return "付款憑證無效或已失效，請重新輸入後再試。";
    if (code === "pending_payment_block")
      return "尚有未付款行程，請先處理款項或聯絡客服。";
    if (reason.code === "invalid_payment_credential")
      return "尚未取得付款憑證，請重試。";
    if (reason.code === "invalid_payment_response")
      return "付款資料暫時無法確認，請重新查詢。";
  }
  return "付款操作未完成，請重新查詢狀態或聯絡客服。";
}
function resolved(intent: Intent, methods: PassengerPaymentMethod[]): boolean {
  if (intent.kind === "bind") {
    if (intent.expectedId)
      return methods.some(
        (method) => method.paymentMethodId === intent.expectedId,
      );
    if (intent.manualConfirmOnly) return false;
    return methods.some(
      (method) => !intent.beforeIds.includes(method.paymentMethodId),
    );
  }
  if (intent.kind === "remove")
    return !methods.some(
      (method) => method.paymentMethodId === intent.targetId,
    );
  return methods.some(
    (method) => method.paymentMethodId === intent.targetId && method.isDefault,
  );
}

/** Actual SDK commands and GET readback; collection/browser/navigation are App ports. */
export function NativePaymentMethodsScreen({
  client,
  fields,
  hostedFieldsView,
  browser,
  pendingBind,
  onSupport,
}: NativePaymentMethodsScreenProps) {
  const [methods, setMethods] = useState<
    PassengerPaymentMethod[] | undefined
  >();
  const [view, setView] = useState<"list" | "add" | "remove">("list");
  const [target, setTarget] = useState<PassengerPaymentMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [outstanding, setOutstanding] = useState<Outstanding | null>(null);
  const outstandingRef = useRef<Outstanding | null>(null);
  const [pendingStorageState, setPendingStorageState] = useState<
    "ready" | "read_failed" | "clear_failed" | "write_failed"
  >("ready");
  const pendingStorageStateRef = useRef<
    "ready" | "read_failed" | "clear_failed" | "write_failed"
  >("ready");
  const failedClearRef = useRef<{
    bindId?: string;
    allowInvalidate?: boolean;
  } | null>(null);
  const failedWriteIntentRef = useRef<Extract<Intent, { kind: "bind" }> | null>(
    null,
  );
  const generation = useRef(0);
  const alive = useRef(false);
  const lock = useRef<number | null>(null);
  const fieldsRef = useRef(fields);
  const fieldsRevision = useRef(0);
  const previousFields = fieldsRef.current;
  if (
    previousFields.status !== fields.status ||
    (previousFields.status === "ready" &&
      fields.status === "ready" &&
      previousFields.port !== fields.port)
  )
    fieldsRevision.current += 1;
  fieldsRef.current = fields;
  const fieldsReady =
    fields.status === "ready" &&
    (fields.port.kind === "synthetic" || hostedFieldsView !== undefined);
  const fieldsReadyRef = useRef(fieldsReady);
  fieldsReadyRef.current = fieldsReady;
  const pendingBindRef = useRef(pendingBind);
  pendingBindRef.current = pendingBind;
  const synthetic =
    (fields.status === "ready" && fields.port.kind === "synthetic") ||
    (browser.status === "ready" && browser.kind === "synthetic");

  async function persistPendingBindUpdate(
    ticket: number,
    intent: Extract<Intent, { kind: "bind" }>,
    port = pendingBindRef.current,
  ): Promise<boolean> {
    if (!port) return true;
    const payload = {
      beforeIds: intent.beforeIds,
      ...(intent.expectedId ? { expectedId: intent.expectedId } : {}),
    };
    try {
      if (intent.bindId !== undefined && port.update) {
        await port.update(intent.bindId, payload);
      } else {
        const assigned = await port.write(payload);
        if (typeof assigned === "string") {
          intent.bindId = assigned;
        }
      }
      if (live(ticket)) {
        failedWriteIntentRef.current = null;
        if (pendingStorageStateRef.current === "write_failed") {
          setPendingStorage("ready");
        }
      }
      return true;
    } catch {
      if (live(ticket)) {
        failedWriteIntentRef.current = intent;
        setPendingStorage("write_failed");
      }
      return false;
    }
  }
  function setPendingStorage(
    next: "ready" | "read_failed" | "clear_failed" | "write_failed",
  ) {
    pendingStorageStateRef.current = next;
    setPendingStorageState(next);
  }
  function publishOutstanding(value: Outstanding | null) {
    outstandingRef.current = value;
    setOutstanding(value);
  }
  function live(ticket: number) {
    return alive.current && generation.current === ticket;
  }
  function begin(): number | null {
    const ticket = generation.current;
    if (!alive.current || lock.current === ticket) return null;
    lock.current = ticket;
    setBusy(true);
    setError("");
    setNotice("");
    return ticket;
  }
  function finish(ticket: number) {
    if (lock.current === ticket) {
      lock.current = null;
      if (live(ticket)) setBusy(false);
    }
  }
  async function loadPendingBind(ticket: number): Promise<boolean> {
    const port = pendingBindRef.current;
    if (!port) {
      if (live(ticket)) setPendingStorage("ready");
      return true;
    }
    try {
      const recovered = await port.read();
      if (!live(ticket)) return false;
      if (
        pendingStorageStateRef.current !== "clear_failed" &&
        pendingStorageStateRef.current !== "write_failed"
      ) {
        setPendingStorage("ready");
      }
      const current = outstandingRef.current;
      if (!recovered) {
        if (current?.intent.kind === "bind" && current.restored) {
          publishOutstanding(null);
        }
        return true;
      }
      const nextIntent: Extract<Intent, { kind: "bind" }> = {
        kind: "bind",
        beforeIds: recovered.beforeIds,
        ...(recovered.expectedId ? { expectedId: recovered.expectedId } : {}),
        ...(recovered.manualConfirmOnly && !recovered.expectedId
          ? { manualConfirmOnly: true }
          : {}),
        ...(recovered.bindId !== undefined ? { bindId: recovered.bindId } : {}),
      };
      if (!current) {
        publishOutstanding({
          intent: nextIntent,
          phase: "pending",
          restored: true,
        });
      } else if (current.intent.kind === "bind" && current.restored) {
        publishOutstanding({
          ...current,
          intent: nextIntent,
        });
      }
      return true;
    } catch {
      if (live(ticket)) setPendingStorage("read_failed");
      return false;
    }
  }
  async function readBack(ticket: number) {
    const result = await client.getMethods();
    if (!live(ticket)) return;
    setMethods(result.methods);
    if (pendingStorageStateRef.current === "read_failed") return;
    let current = outstandingRef.current;
    if (
      current?.intent.kind === "bind" &&
      current.restored &&
      pendingBindRef.current?.peek
    ) {
      const latest = pendingBindRef.current.peek();
      if (latest === null) {
        publishOutstanding(null);
        return;
      }
      if (latest !== undefined) {
        const syncedIntent: Extract<Intent, { kind: "bind" }> = {
          kind: "bind",
          beforeIds: latest.beforeIds,
          ...(latest.expectedId ? { expectedId: latest.expectedId } : {}),
          ...(latest.manualConfirmOnly && !latest.expectedId
            ? { manualConfirmOnly: true }
            : {}),
          ...(latest.bindId !== undefined ? { bindId: latest.bindId } : {}),
        };
        current = { ...current, intent: syncedIntent };
        publishOutstanding(current);
      }
    }
    if (current && resolved(current.intent, result.methods)) {
      publishOutstanding(null);
      setTarget(null);
      setView("list");
      setNotice("付款方式已依伺服器結果更新。");
      if (current.intent.kind === "bind" && pendingBindRef.current) {
        failedWriteIntentRef.current = null;
        const clearOptions = {
          ...(current.intent.bindId !== undefined
            ? { bindId: current.intent.bindId }
            : {}),
          allowInvalidate: true,
        };
        try {
          await pendingBindRef.current.clear(clearOptions);
          if (live(ticket)) {
            failedClearRef.current = null;
            setPendingStorage("ready");
          }
        } catch {
          if (live(ticket)) {
            failedClearRef.current = clearOptions;
            setPendingStorage("clear_failed");
            setError(
              "付款方式已更新，但本機待確認紀錄尚未清除，請點選重新查詢完成清理。",
            );
          }
        }
      }
    }
  }
  async function refresh() {
    const ticket = begin();
    if (ticket === null) return;
    try {
      if (pendingStorageStateRef.current === "clear_failed") {
        try {
          await pendingBindRef.current?.clear(
            failedClearRef.current ?? undefined,
          );
          if (live(ticket)) {
            failedClearRef.current = null;
            setPendingStorage("ready");
          }
        } catch {
          if (live(ticket)) setPendingStorage("clear_failed");
        }
      } else if (pendingStorageStateRef.current === "write_failed") {
        if (failedWriteIntentRef.current) {
          await persistPendingBindUpdate(ticket, failedWriteIntentRef.current);
        } else if (live(ticket)) {
          setPendingStorage("ready");
        }
      } else if (
        pendingStorageStateRef.current === "read_failed" ||
        !outstandingRef.current ||
        (outstandingRef.current.intent.kind === "bind" &&
          outstandingRef.current.restored)
      ) {
        await loadPendingBind(ticket);
      }
      if (!live(ticket)) return;
      await readBack(ticket);
      if (!live(ticket)) return;
      if (pendingStorageStateRef.current === "read_failed") {
        setError(
          "暫時無法讀取本機待確認狀態，為避免重複綁卡已暫停新增，請點選重新查詢。",
        );
      } else if (pendingStorageStateRef.current === "clear_failed") {
        setError(
          "付款方式已更新，但本機待確認紀錄尚未清除，請點選重新查詢完成清理。",
        );
      } else if (pendingStorageStateRef.current === "write_failed") {
        setError(
          "本機待確認紀錄尚未更新，請點選重新查詢完成同步；請勿重複送出。",
        );
      }
    } catch (reason) {
      if (live(ticket)) setError(failureMessage(reason));
    } finally {
      finish(ticket);
    }
  }
  async function initialize() {
    const ticket = begin();
    if (ticket === null) return;
    try {
      const loaded = await loadPendingBind(ticket);
      if (!live(ticket)) return;
      await readBack(ticket);
      if (live(ticket) && !loaded) {
        setError(
          "暫時無法讀取本機待確認狀態，為避免重複綁卡已暫停新增，請點選重新查詢。",
        );
      }
    } catch (reason) {
      if (live(ticket)) setError(failureMessage(reason));
    } finally {
      finish(ticket);
    }
  }
  useEffect(() => {
    generation.current += 1;
    alive.current = true;
    setMethods(undefined);
    setView("list");
    setTarget(null);
    failedClearRef.current = null;
    failedWriteIntentRef.current = null;
    setPendingStorage("ready");
    publishOutstanding(null);
    void initialize();
    return () => {
      alive.current = false;
      generation.current += 1;
    };
  }, [client]);

  async function acceptResult(
    ticket: number,
    result: PaymentMethodResponse,
    intent: Intent,
    persistedBeforeSend = false,
  ) {
    if (!live(ticket)) return;
    if (result.status !== "completed") {
      publishOutstanding({
        intent,
        phase: result.status,
        ...(result.status === "action_required"
          ? { actionUrl: result.nextActionUrl }
          : {}),
      });
      if (intent.kind === "bind" && !persistedBeforeSend)
        await persistPendingBindUpdate(ticket, intent);
      return;
    }
    const confirmedIntent: Intent =
      intent.kind === "bind"
        ? { ...intent, expectedId: result.method.paymentMethodId }
        : intent;
    publishOutstanding({ intent: confirmedIntent, phase: "pending" });
    let persisted = true;
    if (confirmedIntent.kind === "bind")
      persisted = await persistPendingBindUpdate(ticket, confirmedIntent);
    await readBack(ticket);
    if (live(ticket) && outstandingRef.current)
      setError(
        persisted
          ? "結果尚未確認，請重新查詢；請勿重複送出。"
          : "結果尚未確認且本機待確認紀錄尚未更新，請重新查詢；請勿重複送出。",
      );
  }
  async function bind() {
    if (
      outstandingRef.current ||
      pendingStorageStateRef.current !== "ready" ||
      !fieldsReady ||
      fields.status !== "ready"
    )
      return;
    const ticket = begin();
    if (ticket === null) return;
    const port = fields.port;
    const revision = fieldsRevision.current;
    const intent: Extract<Intent, { kind: "bind" }> = {
      kind: "bind",
      beforeIds: (methods ?? []).map((m) => m.paymentMethodId),
    };
    const pendingPort = pendingBindRef.current;
    let bindId: string | undefined;
    let persistedBeforeSend = false;
    let sent = false;
    let bindResponded = false;
    try {
      const command = await port.collectCredential();
      if (!live(ticket)) return;
      if (
        fieldsRevision.current !== revision ||
        fieldsRef.current.status !== "ready" ||
        fieldsRef.current.port !== port ||
        !fieldsReadyRef.current
      ) {
        setError("付款資料收集介面已停用，請重試。");
        return;
      }
      // Let the shared client reject an empty credential locally without writing pending storage.
      if (
        typeof command.providerToken !== "string" ||
        command.providerToken.trim().length === 0
      ) {
        await client.bindMethod(command);
        return;
      }
      if (pendingPort) {
        if (pendingPort.isActive && !pendingPort.isActive()) {
          setError("登入身分已變更，尚未送出綁卡，請重新確認帳號。");
          return;
        }
        try {
          const assigned = await pendingPort.write({
            beforeIds: intent.beforeIds,
          });
          if (typeof assigned === "string") {
            bindId = assigned;
            intent.bindId = assigned;
          }
          persistedBeforeSend = true;
        } catch {
          if (live(ticket)) {
            setError(
              pendingPort.isActive && !pendingPort.isActive()
                ? "登入身分已變更，尚未送出綁卡，請重新確認帳號。"
                : "本機暫時無法保存綁卡待確認狀態，尚未送出綁卡，請重試。",
            );
          }
          return;
        }
        const abortClearOptions = {
          ...(bindId !== undefined ? { bindId } : {}),
          allowInvalidate: true,
        };
        if (!live(ticket)) {
          if (!pendingPort.isActive || pendingPort.isActive()) {
            await pendingPort.clear(abortClearOptions).catch(() => {});
          }
          return;
        }
        if (pendingPort.isActive && !pendingPort.isActive()) {
          setError("登入身分已變更，尚未送出綁卡，請重新確認帳號。");
          return;
        }
        if (
          fieldsRevision.current !== revision ||
          fieldsRef.current.status !== "ready" ||
          fieldsRef.current.port !== port ||
          !fieldsReadyRef.current
        ) {
          if (!pendingPort.isActive || pendingPort.isActive()) {
            await pendingPort.clear(abortClearOptions).catch(() => {});
          }
          setError("付款資料收集介面已停用，請重試。");
          return;
        }
      }
      sent = true;
      const response = await client.bindMethod(command);
      bindResponded = true;
      if (!live(ticket)) {
        if (
          response.status === "completed" &&
          pendingPort &&
          (!pendingPort.isActive || pendingPort.isActive())
        ) {
          const payload = {
            beforeIds: intent.beforeIds,
            expectedId: response.method.paymentMethodId,
          };
          await (
            bindId !== undefined && pendingPort.update
              ? pendingPort.update(bindId, payload)
              : pendingPort.write(payload)
          ).catch(() => {});
        }
        return;
      }
      await acceptResult(ticket, response, intent, persistedBeforeSend);
    } catch (reason) {
      const definiteFailure = !bindResponded && isDefiniteBindFailure(reason);
      const clearOptions = {
        ...(bindId !== undefined ? { bindId } : {}),
        allowInvalidate: true,
      };
      if (!live(ticket)) {
        if (
          persistedBeforeSend &&
          definiteFailure &&
          pendingPort &&
          (!pendingPort.isActive || pendingPort.isActive())
        ) {
          await pendingPort.clear(clearOptions).catch(() => {});
        }
        return;
      }
      if (definiteFailure) {
        if (persistedBeforeSend && pendingPort) {
          try {
            await pendingPort.clear(clearOptions);
            if (live(ticket)) {
              failedClearRef.current = null;
              setPendingStorage("ready");
            }
          } catch {
            if (live(ticket)) {
              failedClearRef.current = clearOptions;
              setPendingStorage("clear_failed");
              setError(
                `${failureMessage(reason)} 本機待確認紀錄尚未清除，請點選重新查詢重試。`,
              );
            }
            return;
          }
        }
        if (live(ticket)) setError(failureMessage(reason));
        return;
      }
      // Retain pending reconciliation target when the POST outcome is unknown or follow-up GET fails.
      if (sent && !outstandingRef.current) {
        publishOutstanding({ intent, phase: "pending" });
        if (!persistedBeforeSend)
          await persistPendingBindUpdate(ticket, intent);
      }
      setError(failureMessage(reason));
    } finally {
      finish(ticket);
    }
  }
  async function change(
    kind: "default" | "remove",
    method: PassengerPaymentMethod,
  ) {
    if (outstandingRef.current || pendingStorageStateRef.current !== "ready")
      return;
    const ticket = begin();
    if (ticket === null) return;
    const intent: Intent = { kind, targetId: method.paymentMethodId };
    try {
      if (kind === "default")
        await acceptResult(
          ticket,
          await client.setDefault(method.paymentMethodId),
          intent,
        );
      else {
        const result = await client.removeMethod(method.paymentMethodId);
        if (!live(ticket)) return;
        if (!result.success) {
          setError("付款方式尚未移除，請重試或聯絡客服。");
          return;
        }
        publishOutstanding({ intent, phase: "pending" });
        await readBack(ticket);
        if (live(ticket) && outstandingRef.current)
          setError("移除結果尚未確認，請重新查詢。");
      }
    } catch (reason) {
      if (live(ticket)) setError(failureMessage(reason));
    } finally {
      finish(ticket);
    }
  }
  async function verify() {
    const current = outstandingRef.current;
    if (!current?.actionUrl || browser.status !== "ready") return;
    const ticket = begin();
    if (ticket === null) return;
    try {
      const result = await browser.port.openAction(current.actionUrl);
      if (!live(ticket)) return;
      await readBack(ticket);
      if (!live(ticket) || !outstandingRef.current) return;
      if (result.type === "cancelled") {
        setError("已取消驗證，付款結果尚未確認；可重新驗證或查詢。");
        return;
      }
      setError("驗證已返回，付款結果仍待確認，請重新查詢。");
    } catch {
      if (live(ticket)) setError("外部驗證未完成，請重新驗證或查詢付款結果。");
    } finally {
      finish(ticket);
    }
  }
  async function dismissPending() {
    const current = outstandingRef.current;
    if (!current?.restored) return;
    const ticket = begin();
    if (ticket === null) return;
    try {
      if (pendingBindRef.current) {
        const clearOptions =
          current.intent.kind === "bind" && current.intent.bindId !== undefined
            ? { bindId: current.intent.bindId }
            : undefined;
        try {
          await pendingBindRef.current.clear(clearOptions);
          if (!live(ticket)) return;
          failedClearRef.current = null;
          failedWriteIntentRef.current = null;
          setPendingStorage("ready");
        } catch {
          if (live(ticket)) setError("暫時無法清除待確認狀態，請重試。");
          return;
        }
      }
      publishOutstanding(null);
    } finally {
      finish(ticket);
    }
  }
  async function support() {
    try {
      await onSupport();
    } catch {
      if (alive.current) setError("無法開啟客服，請撥 02-2944-0985。");
    }
  }
  const blocked =
    busy || outstanding !== null || pendingStorageState !== "ready";
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={styles.heading}>
        付款方式
      </Text>
      {synthetic && (
        <Text testID="payment-demo-notice" style={styles.note}>
          付款示意模式：外部金流與驗證為模擬，未實際扣款。
        </Text>
      )}
      {busy && (
        <View testID="payment-loading">
          <ActivityIndicator />
          <Text style={styles.text}>正在確認付款資料…</Text>
        </View>
      )}
      {error !== "" && (
        <Text
          testID="payment-error"
          accessibilityRole="alert"
          style={styles.note}
        >
          {error}
        </Text>
      )}
      {notice !== "" && (
        <Text testID="payment-success" style={styles.note}>
          {notice}
        </Text>
      )}
      {outstanding && (
        <View testID="payment-outstanding">
          <Text testID="payment-pending" style={styles.text}>
            {outstanding.phase === "action_required"
              ? "尚需完成外部驗證，付款結果待確認。"
              : "付款結果待確認，請勿重複送出。"}
          </Text>
          {outstanding.restored && (
            <Button
              id="payment-dismiss-pending"
              label="關閉待確認狀態"
              disabled={busy}
              onPress={dismissPending}
            />
          )}
          {outstanding.actionUrl &&
            (browser.status === "ready" ? (
              <>
                <Text testID="payment-return-guidance" style={styles.note}>
                  於驗證網頁完成後點選「返回 App
                  付款方式」，系統將重新查詢此帳號的綁卡結果。
                </Text>
                <Button
                  id="payment-verify"
                  label="繼續付款驗證"
                  disabled={busy}
                  onPress={verify}
                />
              </>
            ) : (
              <Text testID="payment-browser-unavailable" style={styles.note}>
                外部驗證瀏覽器尚未提供，此步驟略過；請稍後查詢或聯絡客服。
              </Text>
            ))}
        </View>
      )}
      <Button
        id="payment-refresh"
        label="重新查詢付款方式"
        disabled={busy}
        onPress={refresh}
      />
      {view === "list" ? (
        <>
          {methods?.length === 0 && (
            <Text testID="payment-empty" style={styles.text}>
              尚未新增付款方式。
            </Text>
          )}
          {methods?.map((method) => (
            <View
              key={method.paymentMethodId}
              testID={`payment-method-${method.paymentMethodId}`}
              style={styles.card}
            >
              <Text
                testID={`payment-label-${method.paymentMethodId}`}
                style={styles.text}
              >
                {paymentMethodLabel(method)}
              </Text>
              <Text style={styles.note}>
                到期日 {method.expiryMonth}/{method.expiryYear}
                {paymentMethodExpired(method) ? " · 已過期" : ""}
              </Text>
              {method.isDefault ? (
                <Text
                  testID={`payment-default-${method.paymentMethodId}`}
                  style={styles.note}
                >
                  預設付款方式
                </Text>
              ) : (
                <Button
                  id={`payment-set-default-${method.paymentMethodId}`}
                  label="設為預設"
                  disabled={blocked || paymentMethodExpired(method)}
                  onPress={() => change("default", method)}
                />
              )}
              <Button
                id={`payment-remove-${method.paymentMethodId}`}
                label="移除付款方式"
                disabled={blocked}
                onPress={() => {
                  if (blocked) return;
                  setTarget(method);
                  setView("remove");
                  setError("");
                  setNotice("");
                }}
              />
            </View>
          ))}
          <Button
            id="payment-add"
            label="新增付款方式"
            disabled={blocked || methods === undefined}
            onPress={() => {
              if (blocked || methods === undefined) return;
              setView("add");
              setError("");
              setNotice("");
            }}
          />
        </>
      ) : view === "remove" && target ? (
        <>
          <Text testID="payment-remove-question" style={styles.text}>
            確定移除 {paymentMethodLabel(target)}？
          </Text>
          <Button
            id="payment-confirm-remove"
            label="確認移除"
            disabled={blocked}
            onPress={() => change("remove", target)}
          />
          <Button
            id="payment-back"
            label="返回付款方式"
            disabled={busy}
            onPress={() => {
              if (busy) return;
              setTarget(null);
              setView("list");
              setError("");
            }}
          />
        </>
      ) : (
        <>
          {hostedFieldsView !== undefined && (
            <View testID="payment-hosted-fields">{hostedFieldsView}</View>
          )}
          {fields.status === "ready" && fields.port.kind === "synthetic" && (
            <Text style={styles.note}>
              示意資料由模擬介面提供，沒有真實卡片輸入。
            </Text>
          )}
          {!fieldsReady && hostedFieldsView === undefined && (
            <Text testID="payment-fields-unavailable" style={styles.note}>
              付款資料收集尚未提供，此步驟略過。
            </Text>
          )}
          <Button
            id="payment-bind"
            label="綁定付款方式"
            disabled={blocked || !fieldsReady}
            onPress={bind}
          />
          <Button
            id="payment-back"
            label="返回付款方式"
            disabled={busy}
            onPress={() => {
              if (busy) return;
              setView("list");
              setError("");
            }}
          />
        </>
      )}
      <Button
        id="payment-support"
        label="聯絡客服 02-2944-0985"
        onPress={support}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p5.bg },
  content: { padding: 16, gap: 12 },
  heading: { fontSize: 22, fontWeight: "700", color: p5.ink },
  text: { fontSize: 16, color: p5.ink },
  note: { fontSize: 14, color: p5.mut },
  card: {
    padding: 16,
    gap: 8,
    borderWidth: 1,
    borderColor: p5.line,
    borderRadius: 12,
  },
  button: {
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: p5.line,
  },
  disabled: { opacity: 0.45 },
});
