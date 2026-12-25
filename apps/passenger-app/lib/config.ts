export interface NativePassengerLegalPolicyConfig {
  termsUrl: string;
  privacyUrl: string;
  termsVersion: string;
  privacyVersion: string;
}

export interface NativePassengerLegalPolicyEnvironment {
  termsUrl?: unknown;
  privacyUrl?: unknown;
  termsVersion?: unknown;
  privacyVersion?: unknown;
}

export type NativePassengerBootstrapConfig =
  | { mode: "demo" }
  | {
      mode: "configured";
      baseUrl: string;
      callbackUri: string;
      notificationConsentVersion?: string;
      policy?: NativePassengerLegalPolicyConfig;
    };
export interface NativePassengerBootstrapEnvironment {
  mode: string | undefined;
  apiBaseUrl: string | undefined;
  callbackUri: string | undefined;
  notificationConsentVersion?: string | undefined;
  termsUrl?: string | undefined;
  privacyUrl?: string | undefined;
  termsVersion?: string | undefined;
  privacyVersion?: string | undefined;
}

function firstNonEmpty(
  ...values: Array<string | undefined>
): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Requests append their path to this value as text, so its spelling is checked
 * as well as whether it parses. Keep in step with scripts/check-build-connection.mjs.
 */
function isApiBaseUrl(value: string): boolean {
  return (
    /^https:\/\/[^\s\\/?#@]+(?:\/[^\s\\?#]*)?$/i.test(value) &&
    isHttpsUrl(value)
  );
}

/** Validates complete https legal policy settings; never fabricates URLs or versions. */
export function readNativePassengerLegalPolicy(
  input: NativePassengerLegalPolicyEnvironment | null | undefined,
): NativePassengerLegalPolicyConfig | undefined {
  if (!input || typeof input !== "object") return undefined;
  const termsUrl =
    typeof input.termsUrl === "string" ? input.termsUrl.trim() : "";
  const privacyUrl =
    typeof input.privacyUrl === "string" ? input.privacyUrl.trim() : "";
  const termsVersion =
    typeof input.termsVersion === "string" ? input.termsVersion.trim() : "";
  const privacyVersion =
    typeof input.privacyVersion === "string" ? input.privacyVersion.trim() : "";
  if (
    !termsUrl ||
    !privacyUrl ||
    !termsVersion ||
    !privacyVersion ||
    !isHttpsUrl(termsUrl) ||
    !isHttpsUrl(privacyUrl)
  )
    return undefined;
  return { termsUrl, privacyUrl, termsVersion, privacyVersion };
}

/** Public Expo values only; no inferred cloud hostname, credential or demo fallback. */
export function readNativePassengerBootstrapConfig(
  environment: NativePassengerBootstrapEnvironment = {
    mode: process.env.EXPO_PUBLIC_PASSENGER_MODE,
    apiBaseUrl: process.env.EXPO_PUBLIC_PASSENGER_API_BASE_URL,
    callbackUri: process.env.EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI,
    notificationConsentVersion:
      process.env.EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION,
    termsUrl: firstNonEmpty(
      process.env.EXPO_PUBLIC_PASSENGER_TERMS_URL,
      process.env.EXPO_PUBLIC_TERMS_URL,
      process.env.NEXT_PUBLIC_TERMS_URL,
    ),
    privacyUrl: firstNonEmpty(
      process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_URL,
      process.env.EXPO_PUBLIC_PRIVACY_URL,
      process.env.NEXT_PUBLIC_PRIVACY_URL,
    ),
    termsVersion: firstNonEmpty(
      process.env.EXPO_PUBLIC_PASSENGER_TERMS_VERSION,
      process.env.EXPO_PUBLIC_TERMS_VERSION,
      process.env.NEXT_PUBLIC_TERMS_VERSION,
    ),
    privacyVersion: firstNonEmpty(
      process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION,
      process.env.EXPO_PUBLIC_PRIVACY_VERSION,
      process.env.NEXT_PUBLIC_PRIVACY_VERSION,
    ),
  },
): NativePassengerBootstrapConfig {
  if (environment.mode === "demo") return { mode: "demo" };
  if (environment.mode !== "configured")
    throw new Error("passenger_mode_unconfigured");
  const baseUrl = environment.apiBaseUrl?.trim();
  const callbackUri = environment.callbackUri?.trim();
  if (!baseUrl || !callbackUri || !isApiBaseUrl(baseUrl))
    throw new Error("passenger_connection_unconfigured");
  const notificationConsentVersion =
    environment.notificationConsentVersion?.trim();
  const policy = readNativePassengerLegalPolicy(environment);
  return {
    mode: "configured",
    baseUrl,
    callbackUri,
    ...(notificationConsentVersion ? { notificationConsentVersion } : {}),
    ...(policy ? { policy } : {}),
  };
}
