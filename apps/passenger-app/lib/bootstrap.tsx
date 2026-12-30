import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { PASSENGER_SUPPORT_PHONE } from "@drts/passenger-client";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";
import { PassengerScreenHeader } from "../components/application/passenger-screen-header";
import Constants from "expo-constants";
import * as FileSystem from "expo-file-system";
import * as Linking from "expo-linking";
import * as Sharing from "expo-sharing";
import { NativePassengerApplication } from "../components/application/native-passenger-application";
import { needsLegalPolicyConsent } from "../components/account/passenger-account-screen";
import { createNativePassengerBookingMap } from "../components/booking/native-passenger-booking-map";
import { createNativePassengerRideMap } from "../components/ride/native-passenger-ride-map";
import { createNativePassengerFirebaseNotifications } from "./platform/native-passenger-firebase-notifications";
import { NativeEcpayHostedFields } from "../components/payment/native-ecpay-hosted-fields";
import { NativePassengerRuntime } from "./native-passenger-runtime";
import {
  readNativePassengerBootstrapConfig,
  readNativePassengerLegalPolicy,
  type NativePassengerBootstrapConfig,
  type NativePassengerLegalPolicyEnvironment,
} from "./config";
import { createNativePassengerPlatformPorts } from "./platform/native-passenger-platform-ports";
import { createNativePassengerDemoRuntimeOptions } from "./demo/native-passenger-demo";
import {
  NativePassengerDemoControls,
  createNativePassengerDemoBookingMap,
} from "./demo/native-demo-controls";

export function createNativePassengerBootstrap(
  config: NativePassengerBootstrapConfig,
) {
  if (config.mode === "demo") {
    const options = createNativePassengerDemoRuntimeOptions({
      bookingMap: createNativePassengerDemoBookingMap(),
    });
    return {
      mode: "demo" as const,
      runtime: new NativePassengerRuntime(options),
      demoScenario: options.demoScenario,
    };
  }
  const platform = Platform.OS;
  const app = Constants.expoConfig;
  const nativeNotifications = app?.extra?.passengerNativeNotifications;
  const resolvedPolicy =
    config.policy ??
    readNativePassengerLegalPolicy(
      app?.extra?.passengerLegalPolicy as
        | NativePassengerLegalPolicyEnvironment
        | undefined,
    );
  const policy = resolvedPolicy
    ? {
        termsVersion: resolvedPolicy.termsVersion,
        privacyVersion: resolvedPolicy.privacyVersion,
        async onOpen(kind: "terms" | "privacy"): Promise<void> {
          const target =
            kind === "terms"
              ? resolvedPolicy.termsUrl
              : resolvedPolicy.privacyUrl;
          await Linking.openURL(target);
        },
      }
    : undefined;
  const renderRideMap = createNativePassengerRideMap();
  const ports = createNativePassengerPlatformPorts({
    notifications: createNativePassengerFirebaseNotifications({
      platform,
      appId:
        (platform === "ios"
          ? app?.ios?.bundleIdentifier
          : app?.android?.package) ?? "",
      appVersion: app?.version ?? "",
      notificationConsentVersion: config.notificationConsentVersion ?? "",
      nativeConfigured:
        platform === "ios"
          ? nativeNotifications?.iosConfigured === true
          : platform === "android" &&
            nativeNotifications?.androidConfigured === true,
    }),
    baseUrl: config.baseUrl,
    callbackUri: config.callbackUri,
    fileSystem: FileSystem,
    async openSavedFile(uri, contentType) {
      if (!(await Sharing.isAvailableAsync()))
        throw new Error("目前無法開啟檔案分享，請稍後重試。");
      await Sharing.shareAsync(uri, {
        mimeType: contentType.split(";")[0]?.trim() || contentType,
        dialogTitle: "乘車證明",
      });
    },
  });
  return {
    mode: "configured" as const,
    runtime: new NativePassengerRuntime({
      ...ports,
      baseUrl: config.baseUrl,
      callbackUri: config.callbackUri,
      mode: "configured",
      bookingMap: createNativePassengerBookingMap(),
      ...(policy ? { policy } : {}),
      ...(renderRideMap ? { renderRideMap } : {}),
      renderPaymentFields: (props) => <NativeEcpayHostedFields {...props} />,
    }),
  };
}

function NativePassengerPolicyConsentOverlay({
  runtime,
}: {
  runtime: NativePassengerRuntime;
}) {
  const state = useSyncExternalStore(
    runtime.subscribe,
    runtime.getSnapshot,
    runtime.getSnapshot,
  );
  const policy = runtime.options.policy;
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  const running = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useEffect(() => {
    setAgreed(false);
    setError("");
  }, [state.identityVersion, policy?.termsVersion, policy?.privacyVersion]);

  // In an unconfigured preview the account screen explains why consent is unavailable.
  if (!policy) return null;

  const account = state.account;
  const consentRequired =
    state.phase === "active" && needsLegalPolicyConsent(account, policy);
  if (!consentRequired || !account) return null;

  const isVersionUpdate =
    Boolean(account.termsVersion) || Boolean(account.privacyVersion);

  async function openDocument(kind: "terms" | "privacy") {
    if (!policy) return;
    setError("");
    try {
      await policy.onOpen(kind);
    } catch {
      if (active.current) setError("目前無法開啟條款連結，請稍後重試。");
    }
  }

  async function submitConsent() {
    if (!policy || !account || !agreed || running.current) return;
    const expectedPassengerId = account.drtsPassengerId;
    const expectedIdentityVersion = state.identityVersion;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const current = await runtime.passenger.getAccount();
      if (!active.current) return;
      if (
        current.drtsPassengerId !== expectedPassengerId ||
        runtime.getSnapshot().identityVersion !== expectedIdentityVersion
      ) {
        throw new Error("session_changed");
      }
      const response = await runtime.passenger.updateAccount({
        termsVersion: policy.termsVersion,
        privacyVersion: policy.privacyVersion,
      });
      if (!active.current) return;
      if (
        response.account.drtsPassengerId !== expectedPassengerId ||
        response.account.termsVersion !== policy.termsVersion ||
        response.account.privacyVersion !== policy.privacyVersion
      ) {
        throw new Error("consent_not_persisted");
      }
      runtime.updateAccount(response.account, expectedIdentityVersion);
      setAgreed(false);
    } catch {
      if (active.current) setError("條款與隱私權同意尚未記錄，請重試。");
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function refuseConsent() {
    if (running.current) return;
    const expectedIdentityVersion = state.identityVersion;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const pushMessage = await runtime.beforeSessionEnd();
      if (runtime.getSnapshot().identityVersion !== expectedIdentityVersion)
        return;
      const result = await runtime.session.logout();
      if (!result.localCleared) {
        throw new Error("local_clear_failed");
      }
      const text =
        (result.remoteRevocation === "unconfirmed"
          ? "已清除本機登入；服務端撤銷尚未確認。"
          : "已登出，本機登入資料已清除。") + (pushMessage ?? "");
      await runtime.signedOut(
        {
          reason: "logout",
          message: text,
          remoteRevocation: result.remoteRevocation,
        },
        expectedIdentityVersion,
      );
    } catch {
      if (active.current) setError("目前無法完成登出，請重試。");
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }

  return (
    <Modal visible transparent={false} onRequestClose={() => {}}>
      <ScrollView
        testID="passenger-policy-consent-gate"
        contentContainerStyle={styles.gate}
      >
        <Text
          testID="policy-gate-title"
          accessibilityRole="header"
          style={styles.title}
        >
          {isVersionUpdate ? "條款與隱私權政策已更新" : "首次登入同意條款"}
        </Text>
        <Text testID="policy-gate-description" style={styles.description}>
          {isVersionUpdate
            ? `服務條款或隱私權政策已更新（服務條款 ${policy.termsVersion}／隱私權政策 ${policy.privacyVersion}），請閱讀並同意後繼續使用。`
            : `繼續使用前，請閱讀並同意服務條款（${policy.termsVersion}）與隱私權政策（${policy.privacyVersion}）。`}
        </Text>
        {busy && (
          <ActivityIndicator
            testID="policy-gate-loading"
            accessibilityLabel="處理中"
          />
        )}
        {!!error && (
          <Text testID="policy-gate-error" accessibilityRole="alert">
            {error}
          </Text>
        )}
        <Pressable
          testID="policy-gate-open-terms"
          accessibilityRole="button"
          accessibilityLabel="閱讀服務條款"
          disabled={busy}
          onPress={() => openDocument("terms")}
          style={styles.button}
        >
          <Text>閱讀服務條款</Text>
        </Pressable>
        <Pressable
          testID="policy-gate-open-privacy"
          accessibilityRole="button"
          accessibilityLabel="閱讀隱私權政策"
          disabled={busy}
          onPress={() => openDocument("privacy")}
          style={styles.button}
        >
          <Text>閱讀隱私權政策</Text>
        </Pressable>
        <Text>我已閱讀並同意服務條款與隱私權政策</Text>
        <Switch
          testID="policy-gate-consent"
          accessibilityLabel="我已閱讀並同意服務條款與隱私權政策"
          value={agreed}
          disabled={busy}
          onValueChange={setAgreed}
        />
        <Pressable
          testID="policy-gate-submit"
          accessibilityRole="button"
          accessibilityLabel="同意並繼續"
          disabled={busy || !agreed}
          onPress={submitConsent}
          style={styles.button}
        >
          <Text>同意並繼續</Text>
        </Pressable>
        <Pressable
          testID="policy-gate-refuse"
          accessibilityRole="button"
          accessibilityLabel="不同意並登出"
          disabled={busy}
          onPress={refuseConsent}
          style={styles.button}
        >
          <Text>不同意並登出</Text>
        </Pressable>
      </ScrollView>
    </Modal>
  );
}

function PassengerStartupUnavailable() {
  const [callFailed, setCallFailed] = useState(false);
  async function callSupport() {
    try {
      await Linking.openURL(`tel:${PASSENGER_SUPPORT_PHONE}`);
    } catch {
      setCallFailed(true);
    }
  }

  return (
    <ScrollView testID="passenger-bootstrap-unavailable" style={styles.screen}>
      <PassengerScreenHeader title="無法啟動 App" />
      <View style={styles.gate}>
        <Text accessibilityRole="alert" style={styles.message}>
          這個版本無法連線到叫車服務。請聯絡客服取得可用的安裝版本。
        </Text>
        <Pressable
          testID="passenger-bootstrap-support"
          accessibilityRole="button"
          style={styles.support}
          onPress={callSupport}
        >
          <Text style={styles.supportLabel}>
            聯絡客服 {PASSENGER_SUPPORT_PHONE}
          </Text>
        </Pressable>
        {callFailed && (
          <Text
            testID="passenger-bootstrap-call-error"
            accessibilityRole="alert"
            selectable
            style={styles.message}
          >
            無法開啟電話，請手動撥打 {PASSENGER_SUPPORT_PHONE}。
          </Text>
        )}
      </View>
    </ScrollView>
  );
}

/** Expo entry owns one runtime per mount; the actual Application owns its provider lifecycle. */
export function NativePassengerBootstrap() {
  const [bootstrap] = useState(() => {
    try {
      return createNativePassengerBootstrap(
        readNativePassengerBootstrapConfig(),
      );
    } catch {
      return null;
    }
  });
  if (!bootstrap) return <PassengerStartupUnavailable />;
  return (
    <View style={{ flex: 1 }} testID="passenger-bootstrap">
      {bootstrap.mode === "demo" && (
        <Text testID="passenger-bootstrap-demo">
          模擬示意：使用本機示意資料，沒有真實預約、付款或訊息送達。
        </Text>
      )}
      {bootstrap.mode === "configured" && (
        <NativePassengerPolicyConsentOverlay runtime={bootstrap.runtime} />
      )}
      <NativePassengerApplication runtime={bootstrap.runtime} />
      {bootstrap.mode === "demo" && (
        <NativePassengerDemoControls
          runtime={bootstrap.runtime}
          demoScenario={bootstrap.demoScenario}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p5.bg },
  message: { color: p5.ink, fontSize: 16, lineHeight: 24 },
  support: {
    minHeight: 48,
    justifyContent: "center",
    padding: 12,
    borderRadius: 12,
    backgroundColor: p5.brand,
  },
  supportLabel: {
    color: p5.surface,
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
  gate: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: "600" },
  description: { fontSize: 15 },
  button: { paddingVertical: 12, minHeight: 44 },
});
