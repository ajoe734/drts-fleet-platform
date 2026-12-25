import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import type { CreatePassengerComplaintCommand } from "@drts/contracts";
import type { PassengerPaymentFieldsAvailability } from "@drts/passenger-client";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";
import { PassengerScreenHeader } from "./passenger-screen-header";
import { PassengerLoginScreen } from "../auth/passenger-login-screen";
import { NativeBookingScreen } from "../booking/native-booking-screen";
import { NativePaymentMethodsScreen } from "../payment/native-payment-methods-screen";
import { PassengerAccountScreen } from "../account/passenger-account-screen";
import { PassengerHistoryScreen } from "../history/passenger-history-screen";
import { NativeP5Screen } from "../ride/native-p5-screen";
import { NativePassengerRuntime } from "../../lib/native-passenger-runtime";

const RuntimeContext = createContext<NativePassengerRuntime | null>(null);
export function NativePassengerRuntimeProvider({
  runtime,
  children,
}: {
  runtime: NativePassengerRuntime;
  children: React.ReactNode;
}) {
  useEffect(() => {
    void runtime.start();
    return () => runtime.dispose();
  }, [runtime]);
  return (
    <RuntimeContext.Provider value={runtime}>
      {children}
    </RuntimeContext.Provider>
  );
}
export function useNativePassengerRuntime() {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error("NativePassengerRuntimeProvider is required");
  const state = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );
  return { runtime, state };
}
function NativePassengerPaymentRoute({
  runtime,
  passengerId,
  identityVersion,
}: {
  runtime: NativePassengerRuntime;
  passengerId: string | undefined;
  identityVersion: number;
}) {
  const [managedFields, setManagedFields] =
    useState<PassengerPaymentFieldsAvailability>({ status: "unavailable" });
  const pendingBind = useMemo(
    () =>
      passengerId
        ? runtime.pendingPaymentBindPort(passengerId, identityVersion)
        : undefined,
    [runtime, passengerId, identityVersion],
  );
  const { options, payment: client } = runtime;
  const renderer = options.renderPaymentFields;
  const hostedFieldsView = renderer
    ? renderer({ client, onReady: setManagedFields })
    : options.paymentFieldsView;
  return (
    <NativePaymentMethodsScreen
      client={client}
      fields={renderer ? managedFields : options.paymentFields}
      hostedFieldsView={hostedFieldsView}
      browser={options.paymentBrowser}
      {...(pendingBind ? { pendingBind } : {})}
      onSupport={() => runtime.contactSupport()}
    />
  );
}
function Action({
  id,
  label,
  onPress,
  disabled = false,
}: {
  id: string;
  label: string;
  onPress(): void | Promise<void>;
  disabled?: boolean;
}) {
  return (
    <Pressable
      testID={id}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.action, disabled && styles.actionDisabled]}
    >
      <Text style={styles.actionLabel}>{label}</Text>
    </Pressable>
  );
}
function SupportForm({
  runtime,
  orderId,
  category,
}: {
  runtime: NativePassengerRuntime;
  orderId: string;
  category: "service" | "lost_item";
}) {
  const [selectedCategory, setSelectedCategory] =
    useState<CreatePassengerComplaintCommand["category"]>(category);
  const [content, setContent] = useState("");
  const [description, setDescription] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [caseId, setCaseId] = useState("");
  const [requestId] = useState(() => runtime.options.newRequestId());
  const canSubmit =
    content.trim().length > 0 &&
    (selectedCategory !== "lost_item" || description.trim().length > 0);
  async function submit() {
    if (busy || caseId || !canSubmit) return;
    setBusy(true);
    setError("");
    try {
      const result = await runtime.passenger.createComplaint(
        orderId,
        {
          rideId: orderId,
          category: selectedCategory,
          content: content.trim(),
          contactConsent: consent,
          ...(selectedCategory === "lost_item"
            ? { lostItemDescription: description.trim() }
            : {}),
        },
        requestId,
      );
      if (!result.complaintId) throw new Error("unconfirmed");
      setCaseId(result.complaintId);
    } catch {
      setError("申報尚未完成，請重試；原內容已保留。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScrollView testID="app-support-screen">
      <Text accessibilityRole="header">
        {selectedCategory === "lost_item" ? "遺失物申報" : "行程客訴"}
      </Text>
      {caseId ? (
        <Text testID="app-support-success">申報已送出，案件編號：{caseId}</Text>
      ) : (
        <>
          <Text>問題類型</Text>
          {(
            [
              ["service", "駕駛服務品質"],
              ["fare", "費用問題"],
              ["lost_item", "尋找遺失物"],
              ["other", "其他"],
            ] as const
          ).map(([value, label]) => (
            <Pressable
              key={value}
              testID={`app-support-category-${value}`}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{
                selected: selectedCategory === value,
                disabled: busy,
              }}
              disabled={busy}
              onPress={() => setSelectedCategory(value)}
              style={{ padding: 12, minHeight: 44 }}
            >
              <Text>
                {selectedCategory === value ? "● " : "○ "}
                {label}
              </Text>
            </Pressable>
          ))}
          {selectedCategory === "lost_item" && (
            <>
              <Text>遺失物描述（必填）</Text>
              <TextInput
                testID="app-lost-item"
                accessibilityLabel="遺失物描述（必填）"
                value={description}
                editable={!busy}
                onChangeText={setDescription}
              />
            </>
          )}
          <TextInput
            testID="app-support-content"
            accessibilityLabel="申報內容"
            value={content}
            multiline
            editable={!busy}
            onChangeText={setContent}
          />
          <Text>同意客服聯繫</Text>
          <Switch
            testID="app-support-consent"
            accessibilityLabel="同意客服聯繫"
            value={consent}
            disabled={busy}
            onValueChange={setConsent}
          />
          {!!error && (
            <Text testID="app-support-error" accessibilityRole="alert">
              {error}
            </Text>
          )}
          <Action
            id="app-support-submit"
            label="送出申報"
            disabled={busy || !canSubmit}
            onPress={submit}
          />
        </>
      )}
      <Action
        id="app-support-history"
        label="返回行程紀錄"
        onPress={() => runtime.navigate("history")}
      />
    </ScrollView>
  );
}
function ApplicationBody() {
  const { runtime, state } = useNativePassengerRuntime();
  const options = runtime.options;
  const [paymentBack, setPaymentBack] = useState<"home" | "account">("account");
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");
  useEffect(() => {
    if (
      state.route.kind !== "ride" ||
      state.presentation?.contentKind === "cancelled_terminal"
    )
      return;
    const timer = setInterval(() => runtime.updateClock(), 1000);
    return () => clearInterval(timer);
  }, [runtime, state.route.kind, state.presentation?.contentKind]);
  async function confirmCancel() {
    if (cancelBusy) return;
    setCancelBusy(true);
    setCancelError("");
    try {
      await runtime.confirmCancel();
    } catch {
      setCancelError("取消尚未確認，請重試或重新讀取行程。");
    } finally {
      setCancelBusy(false);
    }
  }
  if (state.phase === "restoring")
    return (
      <View testID="app-restoring" style={styles.screen}>
        <PassengerScreenHeader title="登入或註冊" />
        <View style={styles.startupContent} accessibilityRole="progressbar">
          <ActivityIndicator color={p5.brand} />
          <Text style={styles.startupMessage}>正在恢復登入狀態…</Text>
        </View>
      </View>
    );
  if (state.phase === "unavailable")
    return (
      <View style={styles.screen}>
        <PassengerScreenHeader title="登入或註冊" />
        <View style={styles.startupContent}>
          <Text
            testID="app-start-error"
            accessibilityRole="alert"
            style={styles.startupMessage}
          >
            {state.message}
          </Text>
          <Action
            id="app-retry-start"
            label="重新讀取帳號"
            onPress={() => runtime.retryRestore()}
          />
        </View>
      </View>
    );
  if (state.phase === "signed_out")
    return (
      <View testID="app-login" style={styles.screen}>
        {state.localCleanupPending && (
          <View testID="app-local-cleanup-pending" style={styles.cleanupBanner}>
            <Text
              testID="app-local-cleanup-message"
              accessibilityRole="alert"
              style={styles.cleanupMessage}
            >
              {state.message}
            </Text>
            <Action
              id="app-retry-local-cleanup"
              label="重試清除本機登入"
              disabled={state.localCleanupBusy}
              onPress={() => runtime.retryLocalCleanup()}
            />
          </View>
        )}
        <PassengerLoginScreen
          key={state.identityVersion}
          auth={runtime.auth}
          session={runtime.session}
          passenger={runtime.passenger}
          {...(options.browser.status === "ready"
            ? { browser: options.browser.port }
            : {})}
          callbackUri={options.callbackUri}
          mode={options.mode}
          sessionMessage={state.localCleanupPending ? "" : state.message}
          {...(options.telephone
            ? { onSupport: () => runtime.contactSupport() }
            : {})}
          {...(options.demoOtpHint ? { demoOtpHint: options.demoOtpHint } : {})}
          onAuthenticated={(account) =>
            runtime.authenticate(account, state.identityVersion)
          }
        />
      </View>
    );
  const backRoute =
    state.route.kind === "payment"
      ? paymentBack
      : state.route.kind === "history"
        ? "account"
        : state.route.kind === "support"
          ? "history"
          : "home";
  return (
    <View testID="native-passenger-application" style={styles.screen}>
      {options.mode === "demo" && (
        <Text testID="app-demo-banner">
          模擬示意：外部服務與資料使用測試介面，未執行真實預約、付款或訊息送達。
        </Text>
      )}
      {!!state.message && (
        <Text testID="app-message" accessibilityRole="alert">
          {state.message}
        </Text>
      )}
      {!!state.pushRideNotice && (
        <Text testID="app-push-notice" accessibilityRole="alert">
          {state.pushRideNotice}
        </Text>
      )}
      {state.route.kind !== "home" && (
        <PassengerScreenHeader
          backTestID={`app-nav-${backRoute}`}
          onBack={() => runtime.navigate(backRoute)}
        />
      )}
      <View key={state.identityVersion} style={{ flex: 1 }}>
        {state.route.kind === "home" && (
          <NativeBookingScreen
            client={runtime.booking}
            paymentClient={runtime.payment}
            mode={options.mode}
            map={options.bookingMap}
            now={runtime.now}
            newRequestId={() => options.newRequestId()}
            onCreated={(ride) => runtime.openRide(ride, state.identityVersion)}
            onAccount={() => runtime.navigate("account")}
            onPaymentMethods={() => {
              setPaymentBack("home");
              runtime.navigate("payment");
            }}
            onSessionUnavailable={() => runtime.sessionUnavailable()}
            onSupport={() => runtime.contactSupport()}
          />
        )}
        {state.route.kind === "history" && (
          <PassengerHistoryScreen
            passenger={runtime.passenger}
            mode={options.mode}
            onOpenRide={(ride) => runtime.openRide(ride, state.identityVersion)}
          />
        )}
        {state.route.kind === "payment" && (
          <NativePassengerPaymentRoute
            key={state.identityVersion}
            runtime={runtime}
            passengerId={state.account?.drtsPassengerId}
            identityVersion={state.identityVersion}
          />
        )}
        {state.route.kind === "account" && (
          <PassengerAccountScreen
            passenger={runtime.passenger}
            session={runtime.session}
            beforeSessionEnd={() => runtime.beforeSessionEnd()}
            onDeleteAccount={() => runtime.deleteAccount(state.identityVersion)}
            {...(options.browser.status === "ready"
              ? {
                  oauth: {
                    browser: options.browser.port,
                    callbackUri: options.callbackUri,
                  },
                }
              : {})}
            mode={options.mode}
            accountActions={
              <View style={styles.accountActions}>
                <Action
                  id="app-nav-payment"
                  label="付款方式"
                  onPress={() => {
                    setPaymentBack("account");
                    runtime.navigate("payment");
                  }}
                />
                <Action
                  id="app-nav-history"
                  label="行程紀錄"
                  onPress={() => runtime.navigate("history")}
                />
                {options.notifications?.status === "ready" &&
                  options.notifications.enabled && (
                    <>
                      <Action
                        id="app-enable-notifications"
                        label="設定行程通知"
                        onPress={() => runtime.requestNotifications()}
                      />
                      {!!state.pushMessage && (
                        <Text testID="app-push-status">
                          {state.pushMessage}
                        </Text>
                      )}
                    </>
                  )}
              </View>
            }
            {...(options.policy ? { policy: options.policy } : {})}
            {...(options.demoOtpHint
              ? { demoOtpHint: options.demoOtpHint }
              : {})}
            onAccountChanged={(account) =>
              runtime.updateAccount(account, state.identityVersion)
            }
            onSignedOut={(result) =>
              runtime.signedOut(result, state.identityVersion)
            }
          />
        )}
        {state.route.kind === "support" && (
          <SupportForm
            key={`${state.route.orderId}-${state.route.category}`}
            runtime={runtime}
            orderId={state.route.orderId}
            category={state.route.category}
          />
        )}
        {state.route.kind === "ride" && state.presentation && (
          <View testID="app-ride" style={styles.routeContent}>
            {!options.events && (
              <Text testID="app-events-skipped">
                即時更新尚未提供，已略過此步驟；可重新讀取行程。
              </Text>
            )}
            {!options.receipts && (
              <Text testID="app-download-skipped">
                檔案下載尚未提供，已略過此步驟。
              </Text>
            )}
            {!!state.receiptMessage && (
              <Text testID="app-receipt-message">{state.receiptMessage}</Text>
            )}
            <Action
              id="app-refresh-ride"
              label="重新讀取行程"
              onPress={() => runtime.retryRide()}
            />
            <NativeP5Screen
              presentation={state.presentation}
              actions={runtime.p5Actions()}
              {...(options.renderRideMap
                ? { renderMap: options.renderRideMap }
                : {})}
            />
          </View>
        )}
      </View>
      {state.cancelConfirmation && (
        <Modal
          transparent
          visible
          onRequestClose={() => runtime.dismissCancel()}
        >
          <View testID="app-cancel-confirmation">
            <Text>確認取消這趟行程？任何可取消階段都不收取消費。</Text>
            {!!cancelError && (
              <Text testID="app-cancel-error" accessibilityRole="alert">
                {cancelError}
              </Text>
            )}
            <Action
              id="app-confirm-cancel"
              label="確認取消行程"
              disabled={cancelBusy}
              onPress={confirmCancel}
            />
            <Action
              id="app-keep-ride"
              label="保留行程"
              disabled={cancelBusy}
              onPress={() => runtime.dismissCancel()}
            />
          </View>
        </Modal>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p5.bg },
  startupContent: { padding: 16, gap: 12 },
  startupMessage: { color: p5.ink, fontSize: 15 },
  cleanupBanner: {
    margin: 16,
    marginBottom: 0,
    padding: 12,
    gap: 10,
    backgroundColor: p5.dangerBg,
    borderColor: p5.dangerBd,
    borderWidth: 1,
    borderRadius: 10,
  },
  cleanupMessage: { color: p5.danger, fontSize: 14 },
  accountActions: { gap: 8 },
  routeContent: { flex: 1 },
  action: {
    paddingVertical: 10,
    paddingHorizontal: 14,
    minHeight: 44,
    backgroundColor: p5.surface,
    borderColor: p5.line,
    borderWidth: 1,
    borderRadius: 10,
    justifyContent: "center",
  },
  actionDisabled: { opacity: 0.5 },
  actionLabel: { color: p5.brand, fontWeight: "700", fontSize: 14 },
});
/** No Expo singleton/package assumptions: original App supplies concrete platform ports. */
export function NativePassengerApplication({
  runtime,
}: {
  runtime: NativePassengerRuntime;
}) {
  return (
    <NativePassengerRuntimeProvider runtime={runtime}>
      <ApplicationBody />
    </NativePassengerRuntimeProvider>
  );
}
