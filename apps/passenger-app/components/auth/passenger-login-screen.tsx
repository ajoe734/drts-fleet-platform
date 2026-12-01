import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  PASSENGER_SUPPORT_PHONE,
  PassengerApiError,
  type AuthProvider,
  type PassengerAccount,
  type PassengerClient,
  type PassengerNativeAuthClient,
  type NativePassengerSession,
} from "@drts/passenger-client";
import { PASSENGER_P5_COLORS as p5 } from "@drts/ui-tokens";
import { PassengerScreenHeader } from "../application/passenger-screen-header";
import { readWithTimeout } from "../../lib/native/read-with-timeout";

/** The App adapter opens the API authUrl in the system browser. */
export interface PassengerOAuthBrowserPort {
  openAuthSession(
    authUrl: string,
    redirectUri: string,
  ): Promise<{ type: "success"; url: string } | { type: "cancel" | "dismiss" }>;
}
export interface PassengerLoginScreenProps {
  auth: PassengerNativeAuthClient;
  session: NativePassengerSession;
  passenger: PassengerClient;
  browser?: PassengerOAuthBrowserPort;
  callbackUri: string;
  mode: "configured" | "demo";
  /** Synthetic fixture hint, visible only in explicit demo mode. */
  demoOtpHint?: string;
  rehearsalLoginOrigin?: string;
  sessionMessage?: string;
  onSupport?: () => void | Promise<void>;
  onAuthenticated(account: PassengerAccount): void | Promise<void>;
}
type Busy =
  | "providers"
  | "request"
  | "verify"
  | "oauth"
  | "browser"
  | "account"
  | null;
type OtpProvider = "phone" | "email";
const OTP_RESEND_SECONDS = 60;
const providerLabels = { google: "Google", facebook: "Facebook", line: "LINE" };
const progress: Record<Exclude<Busy, null>, string> = {
  providers: "正在讀取登入方式…",
  request: "正在取得驗證碼…",
  verify: "正在確認驗證並儲存登入狀態…",
  oauth: "正在準備第三方登入…",
  browser: "請在系統瀏覽器完成登入…",
  account: "正在讀取帳號…",
};
function failureMessage(error: unknown): string {
  if (error instanceof PassengerApiError) {
    if (error.code === "invalid_code") return "驗證碼不正確，請重新輸入。";
    if (error.code === "challenge_locked") return "驗證碼已失效，請重新取得。";
    if (error.code === "too_many_requests") return "請稍後再試。";
    if (["not_configured", "unsupported_provider"].includes(error.code))
      return "此登入方式尚未設定。";
    if (error.code === "invalid_grant") return "第三方登入未完成，請重新嘗試。";
  }
  return "登入流程暫時無法完成，請重試。";
}
function maskOtpTarget(provider: OtpProvider, target: string): string {
  if (provider === "phone") return `•••• ${target.slice(-3)}`;
  const separator = target.lastIndexOf("@");
  return separator > 0 ? `${target[0]}•••${target.slice(separator)}` : "••••";
}
const SUPPORTED_NATIVE_PASSENGER_OAUTH_CALLBACK_PATTERN =
  /^drtspassenger:\/\/(?:auth|oauth)(?:\/callback)?$/;

export function isSupportedNativePassengerOAuthCallbackUri(
  callbackUri: string,
): boolean {
  return SUPPORTED_NATIVE_PASSENGER_OAUTH_CALLBACK_PATTERN.test(
    callbackUri.trim(),
  );
}

/** Only callback query fields; transactionId remains the API start response. */
export function callbackFields(
  url: string,
  expectedState?: string,
  expectedCallbackUri?: string,
): { code: string; state: string } | null {
  if (expectedCallbackUri !== undefined) {
    const returnedBase = url.split(/[?#]/, 1)[0];
    const expectedBase = expectedCallbackUri.trim().split(/[?#]/, 1)[0];
    if (!returnedBase || returnedBase !== expectedBase) return null;
  }
  const query = url.split("?")[1]?.split("#")[0] ?? "";
  const fields: Record<string, string> = {};
  try {
    for (const segment of query.split("&")) {
      const at = segment.indexOf("=");
      if (at < 0) continue;
      fields[decodeURIComponent(segment.slice(0, at).replace(/\+/g, " "))] =
        decodeURIComponent(segment.slice(at + 1).replace(/\+/g, " "));
    }
  } catch {
    return null;
  }
  if (!fields.code || !fields.state || fields.error) return null;
  if (expectedState !== undefined && fields.state !== expectedState)
    return null;
  return { code: fields.code, state: fields.state };
}
function Action({
  id,
  label,
  disabled,
  variant = "secondary",
  onPress,
}: {
  id: string;
  label: string;
  disabled?: boolean;
  variant?: "primary" | "secondary" | "link";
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
      style={[styles.button, styles[variant], disabled && styles.disabled]}
    >
      <Text
        style={[
          styles.buttonText,
          variant === "primary" && styles.primaryText,
          variant === "link" && styles.linkText,
          disabled && styles.disabledText,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** Login only: persisted authority stays in the shared session/API, not UI state. */
export function PassengerLoginScreen(props: PassengerLoginScreenProps) {
  const {
    auth,
    session,
    passenger,
    browser,
    callbackUri,
    mode,
    onAuthenticated,
  } = props;
  const [providers, setProviders] = useState<AuthProvider[]>([]);
  const [provider, setProvider] = useState<OtpProvider | null>(null);
  const [target, setTarget] = useState("");
  const [targetBlurred, setTargetBlurred] = useState(false);
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<{
    id: string;
    target: string;
    provider: OtpProvider;
    resendAt: number;
  } | null>(null);
  const [resendSeconds, setResendSeconds] = useState(0);
  const [busy, setBusy] = useState<Busy>("providers");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [needsAccount, setNeedsAccount] = useState(false);
  const demo = mode === "demo";
  const label = (text: string) => (demo ? `模擬${text}` : text);

  const loadProviders = useCallback(async () => {
    setBusy("providers");
    setError(null);
    try {
      const result = await readWithTimeout(auth.getProviders());
      setProviders(result.providers);
    } catch {
      setProviders([]);
      setError("無法讀取登入方式，請重試。");
    } finally {
      setBusy(null);
    }
  }, [auth]);
  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);
  useEffect(() => {
    if (!challenge) return;
    const timer = setInterval(() => {
      const remaining = Math.max(
        0,
        Math.ceil((challenge.resendAt - Date.now()) / 1000),
      );
      setResendSeconds(remaining);
      if (remaining === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [challenge]);

  async function readAccount() {
    setBusy("account");
    const account = await passenger.getAccount();
    await onAuthenticated(account);
    setNeedsAccount(false);
    setInfo(demo ? "示意登入完成。" : "登入成功。");
  }
  async function requestOtp() {
    if (
      busy ||
      !provider ||
      !validTarget ||
      (challenge && Date.now() < challenge.resendAt)
    )
      return;
    setBusy("request");
    setError(null);
    setInfo(null);
    try {
      const submitted = { target: submittedTarget, provider };
      const result = await session.requestOtp({
        ...submitted,
        purpose: "login",
      });
      if (!result.success) {
        setError("驗證碼尚未寄出，請重試。");
        return;
      }
      setChallenge({
        id: result.challenge,
        ...submitted,
        resendAt: Date.now() + OTP_RESEND_SECONDS * 1000,
      });
      setResendSeconds(OTP_RESEND_SECONDS);
      setCode("");
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  async function verifyOtp() {
    if (busy || !challenge || !/^\d{6}$/.test(code)) return;
    setBusy("verify");
    setError(null);
    setInfo(null);
    try {
      const result = await session.verifyOtp({
        target: challenge.target,
        provider: challenge.provider,
        challenge: challenge.id,
        code,
      });
      if (result.result !== "logged_in") {
        setError("尚未完成登入，請重新嘗試。");
        return;
      }
      // Shared session already awaited token persistence; /me now gets that Bearer.
      setNeedsAccount(true);
      await readAccount();
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  async function oauth(provider: "google" | "facebook" | "line") {
    if (busy || !browser) return;
    setError(null);
    setInfo(null);
    if (!isSupportedNativePassengerOAuthCallbackUri(callbackUri)) {
      setError("此登入方式尚未設定。");
      return;
    }
    setBusy("oauth");
    try {
      const start = await session.oauthStart({
        provider,
        redirectUri: callbackUri,
        purpose: "login",
      });
      setBusy("browser");
      const returned = await browser.openAuthSession(
        start.authUrl,
        callbackUri,
      );
      if (returned.type !== "success") {
        setInfo("已取消第三方登入。");
        return;
      }
      const fields = callbackFields(returned.url, start.state, callbackUri);
      if (!fields) {
        setError("第三方登入未完成，請重新嘗試。");
        return;
      }
      const result = await session.oauthCallback({
        provider,
        ...fields,
        transactionId: start.transactionId,
      });
      if (result.result !== "logged_in") {
        setError("尚未完成登入，請重新嘗試。");
        return;
      }
      setNeedsAccount(true);
      await readAccount();
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  async function retryAccount() {
    if (busy) return;
    setError(null);
    setInfo(null);
    try {
      await readAccount();
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  function chooseProvider(next: OtpProvider | null) {
    setProvider(next);
    setTarget("");
    setTargetBlurred(false);
    setChallenge(null);
    setCode("");
    setError(null);
    setInfo(null);
  }
  const rehearsalOrigin = props.rehearsalLoginOrigin
    ?.trim()
    .replace(/\/+$/, "");
  async function quickRehearsalLogin() {
    if (busy || demo || !rehearsalOrigin) return;
    setBusy("request");
    setError(null);
    setInfo(null);
    try {
      const candidatePhone = `09000000${String(Math.floor(10 + Math.random() * 89))}`;
      const res = await fetch(
        `${rehearsalOrigin}/api/passenger-app/review-demo/otp`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: rehearsalOrigin,
          },
          body: JSON.stringify({ target: candidatePhone }),
        },
      );
      const payload = (await res.json()) as {
        data?: { challenge?: string; code?: string };
      };
      const otpChallenge = payload?.data?.challenge;
      const otpCode = payload?.data?.code;
      if (!res.ok || !otpChallenge || !otpCode) {
        setError("測試帳號驗證碼暫時無法取得，請稍後再試。");
        return;
      }
      setBusy("verify");
      const result = await session.verifyOtp({
        target: candidatePhone,
        provider: "phone",
        challenge: otpChallenge,
        code: otpCode,
      });
      if (result.result !== "logged_in") {
        setError("尚未完成登入，請重新嘗試。");
        return;
      }
      setNeedsAccount(true);
      await readAccount();
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(null);
    }
  }
  const submittedTarget =
    provider === "phone" ? target.replace(/[\s-]/g, "") : target.trim();
  const validTarget =
    provider === "phone"
      ? /^(?:09\d{8}|8869\d{8}|\+[1-9]\d{7,14})$/.test(submittedTarget)
      : /^[^\s@]+@[^\s@]+$/.test(submittedTarget);
  const otpProviders = (["phone", "email"] as const).filter((item) =>
    providers.includes(item),
  );
  const oauthProviders =
    browser && isSupportedNativePassengerOAuthCallbackUri(callbackUri)
      ? (["google", "facebook", "line"] as const).filter((item) =>
          providers.includes(item),
        )
      : [];
  const unavailable =
    busy === null && otpProviders.length === 0 && oauthProviders.length === 0;
  const targetLabel = provider === "phone" ? "手機號碼" : "Email";
  const title = challenge
    ? "輸入驗證碼"
    : provider
      ? provider === "phone"
        ? "手機號碼登入"
        : "Email 登入"
      : "登入或註冊";
  const canGoBack = provider !== null && !busy && !needsAccount;

  async function contactSupport() {
    try {
      await props.onSupport?.();
    } catch {
      setInfo(`請撥打客服 ${PASSENGER_SUPPORT_PHONE}。`);
    }
  }

  return (
    <View style={styles.screen}>
      <PassengerScreenHeader
        title={title}
        {...(canGoBack ? { onBack: () => chooseProvider(null) } : {})}
      />
      <ScrollView
        testID="passenger-login-screen"
        style={styles.screen}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.content}>
          {demo && (
            <Text testID="auth-demo-banner" style={styles.notice}>
              模擬登入使用測試資料，不是正式帳號或真實訊息。
            </Text>
          )}
          {!!props.sessionMessage && (
            <Text testID="app-session-message" style={styles.note}>
              {props.sessionMessage}
            </Text>
          )}
          {busy && (
            <View
              testID="auth-loading"
              accessibilityRole="progressbar"
              style={styles.progress}
            >
              <ActivityIndicator color={p5.brand} />
              <Text testID="auth-progress" style={styles.note}>
                {progress[busy]}
              </Text>
            </View>
          )}
          {error && (
            <Text
              testID="auth-error"
              accessibilityRole="alert"
              style={styles.error}
            >
              {error}
            </Text>
          )}
          {info && (
            <Text testID="auth-info" style={styles.note}>
              {info}
            </Text>
          )}
          {needsAccount ? (
            <Action
              id="auth-retry-account"
              label="重新讀取帳號"
              disabled={busy !== null}
              variant="primary"
              onPress={retryAccount}
            />
          ) : provider ? (
            <View testID="auth-otp-form" style={styles.form}>
              {challenge ? (
                <View testID="auth-challenge" style={styles.form}>
                  <Text testID="auth-otp-destination" style={styles.note}>
                    驗證碼已傳送至{" "}
                    {maskOtpTarget(challenge.provider, challenge.target)}。
                  </Text>
                  {demo && props.demoOtpHint && (
                    <Text testID="auth-demo-otp-hint" style={styles.notice}>
                      示意驗證碼：{props.demoOtpHint}
                    </Text>
                  )}
                  <View style={styles.field}>
                    <Text style={styles.fieldLabel}>驗證碼（6 位數）</Text>
                    <TextInput
                      testID="auth-code"
                      accessibilityLabel="六位數驗證碼"
                      placeholder="000000"
                      placeholderTextColor={p5.mut}
                      keyboardType="number-pad"
                      autoComplete="one-time-code"
                      value={code}
                      onChangeText={(value) =>
                        setCode(value.replace(/\D/g, ""))
                      }
                      maxLength={6}
                      editable={busy === null}
                      style={styles.input}
                    />
                  </View>
                  <Action
                    id="auth-verify-otp"
                    label={label("驗證並登入")}
                    disabled={busy !== null || !/^\d{6}$/.test(code)}
                    variant="primary"
                    onPress={verifyOtp}
                  />
                  <Action
                    id="auth-request-otp"
                    label={
                      resendSeconds > 0
                        ? `${resendSeconds} 秒後可重新傳送`
                        : label("重新傳送驗證碼")
                    }
                    disabled={busy !== null || resendSeconds > 0}
                    variant="link"
                    onPress={requestOtp}
                  />
                </View>
              ) : (
                <>
                  <Text style={styles.note}>
                    輸入{targetLabel}，我們會傳送 6 位數驗證碼給您。
                  </Text>
                  <View style={styles.field}>
                    <Text style={styles.fieldLabel}>{targetLabel}</Text>
                    <TextInput
                      testID="auth-target"
                      accessibilityLabel={targetLabel}
                      placeholder={
                        provider === "phone"
                          ? "0912 345 678"
                          : "name@example.com"
                      }
                      placeholderTextColor={p5.mut}
                      value={target}
                      onChangeText={setTarget}
                      onBlur={() => setTargetBlurred(true)}
                      editable={busy === null}
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete={provider === "phone" ? "tel" : "email"}
                      keyboardType={
                        provider === "phone" ? "phone-pad" : "email-address"
                      }
                      style={styles.input}
                    />
                    {targetBlurred && !!submittedTarget && !validTarget && (
                      <Text style={styles.error} accessibilityRole="alert">
                        {provider === "phone"
                          ? "請輸入 09 開頭的 10 位手機號碼，或含國碼的號碼。"
                          : "請輸入正確的 Email，例如 name@example.com。"}
                      </Text>
                    )}
                  </View>
                  <Action
                    id="auth-request-otp"
                    label={label("傳送驗證碼")}
                    disabled={busy !== null || !validTarget}
                    variant="primary"
                    onPress={requestOtp}
                  />
                </>
              )}
              {canGoBack && (
                <Action
                  id="auth-choose-method"
                  label="改用其他方式登入"
                  variant="link"
                  onPress={() => chooseProvider(null)}
                />
              )}
            </View>
          ) : unavailable ? (
            <View style={styles.form}>
              <Text testID="auth-unavailable" style={styles.welcome}>
                登入服務暫時無法使用
              </Text>
              <Text style={styles.note}>
                請稍後再試。需要預約叫車，可聯絡客服。
              </Text>
              <Action
                id="auth-reload-providers"
                label="重新整理"
                onPress={loadProviders}
              />
            </View>
          ) : (
            (otpProviders.length > 0 || oauthProviders.length > 0) && (
              <View style={styles.methods}>
                <Text style={styles.welcome}>歡迎使用智行叫車</Text>
                <Text style={styles.note}>
                  選擇一種方式繼續。第一次登入會自動建立帳號。
                </Text>
                {otpProviders.map((item) => (
                  <Action
                    key={item}
                    id={`auth-channel-${item}`}
                    label={label(
                      item === "phone" ? "使用手機號碼登入" : "使用 Email 登入",
                    )}
                    disabled={busy !== null}
                    onPress={() => chooseProvider(item)}
                  />
                ))}
                {otpProviders.length > 0 && oauthProviders.length > 0 && (
                  <Text style={styles.alternative}>或使用以下帳號</Text>
                )}
                {oauthProviders.map((item) => (
                  <Action
                    key={item}
                    id={`auth-oauth-${item}`}
                    label={label(`${providerLabels[item]} 登入`)}
                    disabled={busy !== null}
                    onPress={() => oauth(item)}
                  />
                ))}
                {!demo && rehearsalOrigin && (
                  <Action
                    id="auth-quick-rehearsal-login"
                    label="測試帳號一鍵登入（共用測試環境）"
                    disabled={busy !== null}
                    onPress={quickRehearsalLogin}
                  />
                )}
              </View>
            )
          )}
        </View>
        <View style={styles.footer}>
          {props.onSupport ? (
            <Action
              id="auth-support"
              label={`客服 ${PASSENGER_SUPPORT_PHONE}`}
              variant="link"
              onPress={contactSupport}
            />
          ) : (
            <Text style={styles.note}>客服 {PASSENGER_SUPPORT_PHONE}</Text>
          )}
          <Text style={styles.note}>本服務僅提供預約叫車。</Text>
        </View>
      </ScrollView>
    </View>
  );
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: p5.bg },
  scrollContent: { flexGrow: 1, paddingHorizontal: 20, paddingVertical: 24 },
  content: { gap: 14 },
  methods: { gap: 10 },
  form: { gap: 16 },
  field: { gap: 6 },
  welcome: { color: p5.ink, fontSize: 22, fontWeight: "800" },
  note: { color: p5.mut, fontSize: 14, lineHeight: 22 },
  alternative: {
    color: p5.mut,
    fontSize: 13,
    textAlign: "center",
    paddingVertical: 4,
  },
  error: { color: p5.danger, fontSize: 14 },
  progress: { flexDirection: "row", alignItems: "center", gap: 8 },
  notice: {
    color: p5.ink,
    backgroundColor: p5.brandBg,
    padding: 12,
    borderRadius: 10,
  },
  fieldLabel: { color: p5.ink, fontSize: 14, fontWeight: "700" },
  input: {
    minHeight: 50,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: "#8794A3",
    borderRadius: 10,
    backgroundColor: p5.surface,
    color: p5.ink,
    fontSize: 17,
  },
  button: {
    minHeight: 48,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  primary: { backgroundColor: p5.brand },
  secondary: {
    backgroundColor: p5.surface,
    borderWidth: 1,
    borderColor: "#C9D2DC",
  },
  link: { alignSelf: "center" },
  disabled: { backgroundColor: p5.line, borderColor: p5.line },
  buttonText: {
    color: p5.ink,
    fontSize: 15,
    fontWeight: "700",
    textAlign: "center",
  },
  primaryText: { color: p5.surface },
  linkText: { color: p5.brand },
  disabledText: { color: p5.mut },
  footer: { marginTop: "auto", paddingTop: 24, alignItems: "center" },
});
