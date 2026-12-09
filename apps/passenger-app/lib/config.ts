export interface NativePassengerBootstrapPolicy {
  termsUrl: string;
  privacyUrl: string;
  termsVersion: string;
  privacyVersion: string;
}
export type NativePassengerBootstrapConfig =
  | { mode: "demo" }
  | {
      mode: "configured";
      baseUrl: string;
      callbackUri: string;
      notificationConsentVersion?: string;
      policy?: NativePassengerBootstrapPolicy;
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

/** Public Expo values only; no inferred cloud hostname, credential or demo fallback. */
export function readNativePassengerBootstrapConfig(
  environment: NativePassengerBootstrapEnvironment = {
    mode: process.env.EXPO_PUBLIC_PASSENGER_MODE,
    apiBaseUrl: process.env.EXPO_PUBLIC_PASSENGER_API_BASE_URL,
    callbackUri: process.env.EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI,
    notificationConsentVersion:
      process.env.EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION,
    termsUrl: process.env.EXPO_PUBLIC_PASSENGER_TERMS_URL,
    privacyUrl: process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_URL,
    termsVersion: process.env.EXPO_PUBLIC_PASSENGER_TERMS_VERSION,
    privacyVersion: process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION,
  },
): NativePassengerBootstrapConfig {
  if (environment.mode === "demo") return { mode: "demo" };
  if (environment.mode !== "configured")
    throw new Error("passenger_mode_unconfigured");
  const baseUrl = environment.apiBaseUrl?.trim();
  const callbackUri = environment.callbackUri?.trim();
  if (!baseUrl || !callbackUri)
    throw new Error("passenger_connection_unconfigured");
  const notificationConsentVersion =
    environment.notificationConsentVersion?.trim();
  const termsUrl = environment.termsUrl?.trim();
  const privacyUrl = environment.privacyUrl?.trim();
  const termsVersion = environment.termsVersion?.trim();
  const privacyVersion = environment.privacyVersion?.trim();
  const policy: NativePassengerBootstrapPolicy | undefined =
    termsUrl && privacyUrl && termsVersion && privacyVersion
      ? { termsUrl, privacyUrl, termsVersion, privacyVersion }
      : undefined;
  return {
    mode: "configured",
    baseUrl,
    callbackUri,
    ...(notificationConsentVersion ? { notificationConsentVersion } : {}),
    ...(policy ? { policy } : {}),
  };
}
