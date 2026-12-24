import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExpoConfig } from "expo/config";

function configuredGoogleServicesFile(value: string | undefined) {
  const file = value?.trim();
  if (!file) return undefined;
  try {
    return statSync(resolve(__dirname, file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

function firstNonEmpty(...values: Array<string | undefined>) {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isHttpsUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function configuredLegalPolicy() {
  const termsUrl = firstNonEmpty(
    process.env.EXPO_PUBLIC_PASSENGER_TERMS_URL,
    process.env.EXPO_PUBLIC_TERMS_URL,
    process.env.NEXT_PUBLIC_TERMS_URL,
  );
  const privacyUrl = firstNonEmpty(
    process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_URL,
    process.env.EXPO_PUBLIC_PRIVACY_URL,
    process.env.NEXT_PUBLIC_PRIVACY_URL,
  );
  const termsVersion = firstNonEmpty(
    process.env.EXPO_PUBLIC_PASSENGER_TERMS_VERSION,
    process.env.EXPO_PUBLIC_TERMS_VERSION,
    process.env.NEXT_PUBLIC_TERMS_VERSION,
  );
  const privacyVersion = firstNonEmpty(
    process.env.EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION,
    process.env.EXPO_PUBLIC_PRIVACY_VERSION,
    process.env.NEXT_PUBLIC_PRIVACY_VERSION,
  );
  if (
    !termsUrl ||
    !privacyUrl ||
    !termsVersion ||
    !privacyVersion ||
    !isHttpsUrl(termsUrl) ||
    !isHttpsUrl(privacyUrl)
  ) {
    return { configured: false as const };
  }
  return {
    configured: true as const,
    termsUrl,
    privacyUrl,
    termsVersion,
    privacyVersion,
  };
}

/** Primary temporary identifiers; original Store/signing decision is external. */
export default function passengerAppConfig(): ExpoConfig {
  const androidGoogleServicesFile = configuredGoogleServicesFile(
    process.env.PASSENGER_GOOGLE_SERVICES_ANDROID_FILE,
  );
  const iosGoogleServicesFile = configuredGoogleServicesFile(
    process.env.PASSENGER_GOOGLE_SERVICES_IOS_FILE,
  );
  const androidApiKey = process.env.GOOGLE_MAPS_ANDROID_KEY?.trim();
  const easProjectId = process.env.PASSENGER_APP_EAS_PROJECT_ID?.trim();
  const iosApsEnvironment =
    process.env.PASSENGER_IOS_APS_ENVIRONMENT?.trim() || "development";

  return {
    name: "智行乘客",
    slug: "drts-passenger-app",
    version: "0.1.0",
    scheme: "drtspassenger",
    orientation: "portrait",
    userInterfaceStyle: "light",
    icon: "./assets/icon.png",
    plugins: [
      "expo-router",
      // The app never asks for biometrics, so leave out the plugin's Face ID text.
      ["expo-secure-store", { faceIDPermission: false }],
      ["expo-build-properties", { ios: { useFrameworks: "static" } }],
      "./plugins/with-passenger-firebase.cjs",
      "./plugins/with-passenger-ios-firebase-podfile.cjs",
    ],
    ios: {
      bundleIdentifier: "com.cctechsupport.drts.passenger",
      supportsTablet: true,
      ...(iosGoogleServicesFile
        ? {
            googleServicesFile: iosGoogleServicesFile,
            entitlements: { "aps-environment": iosApsEnvironment },
            infoPlist: { UIBackgroundModes: ["remote-notification"] },
          }
        : {}),
    },
    android: {
      package: "com.cctechsupport.drts.passenger",
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#0D9488",
      },
      ...(androidGoogleServicesFile
        ? { googleServicesFile: androidGoogleServicesFile }
        : {}),
      ...(androidApiKey
        ? { config: { googleMaps: { apiKey: androidApiKey } } }
        : {}),
    },
    extra: {
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
      passengerNativeNotifications: {
        iosConfigured: Boolean(iosGoogleServicesFile),
        androidConfigured: Boolean(androidGoogleServicesFile),
      },
      passengerNativeMaps: {
        androidApiKeyConfigured: Boolean(androidApiKey),
      },
      passengerLegalPolicy: configuredLegalPolicy(),
    },
  };
}
