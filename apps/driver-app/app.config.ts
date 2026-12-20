import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";
import type { ConfigPlugin } from "expo/config-plugins";

import staticApp from "./app.json";

const staticConfig = staticApp.expo as ExpoConfig;
const DEFAULT_PRODUCTION_API_URL = "https://api.smarttransport.tw";
const LEGACY_DIRECT_API_URL = "https://drts-api-kdhu6wzufa-uc.a.run.app";

function resolveConfiguredApiBaseUrl(
  ...candidates: Array<string | undefined>
): string {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim().replace(/\/+$/, "");
    if (trimmed && trimmed !== LEGACY_DIRECT_API_URL) {
      return trimmed;
    }
  }
  return DEFAULT_PRODUCTION_API_URL;
}

const appRequire = createRequire(__filename);
const firebaseApp = "@react-native-firebase/app";
const firebaseMessaging = "@react-native-firebase/messaging";

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function matchesAndroidApp(contents: string, packageName?: string) {
  const { project_info, client } = JSON.parse(contents);
  // The Google Services task uses the first matching package in a multi-client file.
  const selected = Array.isArray(client)
    ? client.find(
        (entry) =>
          entry?.client_info?.android_client_info?.package_name === packageName,
      )
    : undefined;
  return (
    nonEmpty(packageName) &&
    nonEmpty(project_info?.project_id) &&
    nonEmpty(project_info?.project_number) &&
    nonEmpty(selected?.client_info?.mobilesdk_app_id) &&
    nonEmpty(selected?.api_key?.[0]?.current_key)
  );
}

function expoPlist() {
  // Use the same plist parser as Expo's iOS Google Services mod.
  const expoRequire = createRequire(appRequire.resolve("expo/package.json"));
  const pluginRequire = createRequire(
    expoRequire.resolve("@expo/config-plugins"),
  );
  return pluginRequire("@expo/plist").default;
}

function matchesIosApp(contents: string, bundleIdentifier?: string) {
  const plist = expoPlist().parse(contents);
  return (
    nonEmpty(bundleIdentifier) &&
    plist.BUNDLE_ID === bundleIdentifier &&
    nonEmpty(plist.GOOGLE_APP_ID) &&
    nonEmpty(plist.GCM_SENDER_ID) &&
    nonEmpty(plist.PROJECT_ID) &&
    nonEmpty(plist.API_KEY)
  );
}

function remoteNotificationModes(modes: string[] = []) {
  return [...new Set([...modes, "remote-notification"])];
}

function configuredDriverGoogleServicesFile(
  value: string | undefined,
  matchesApp: (contents: string) => boolean,
) {
  const file = value?.trim();
  if (!file) return undefined;
  const path = resolve(__dirname, file);
  try {
    if (statSync(path).isFile() && matchesApp(readFileSync(path, "utf8"))) {
      return file;
    }
  } catch {
    // Missing, unreadable or invalid input disables only this platform.
    return undefined;
  }
}

// RNFirebase 23.8.8's combined app plugin requires BOTH files. Its platform
// helpers let a single-platform build skip the other platform's copy/init mods.
function withDriverFirebaseApp(config: ExpoConfig): ExpoConfig {
  const root = dirname(appRequire.resolve(`${firebaseApp}/package.json`));
  if (config.ios?.googleServicesFile) {
    const ios = appRequire(join(root, "plugin/build/ios"));
    config = ios.withFirebaseAppDelegate(config);
    config = ios.withIosGoogleServicesFile(config);
  }
  if (config.android?.googleServicesFile) {
    const android = appRequire(join(root, "plugin/build/android"));
    config = android.withBuildscriptDependency(config);
    config = android.withApplyGoogleServicesPlugin(config);
    config = android.withCopyAndroidGoogleServices(config);
  }
  return config;
}

// Expo accepts inline functions in dynamic configs and serializes them by name.
type DriverPlugins = NonNullable<ExpoConfig["plugins"]>;
type DriverPlugin = DriverPlugins[number] | ConfigPlugin;

function driverPlugins(config: ExpoConfig): DriverPlugins {
  const existing: DriverPlugin[] = config.plugins ?? [];
  const plugins = existing.filter((plugin) => {
    if (typeof plugin === "function") return plugin !== withDriverFirebaseApp;
    const name = Array.isArray(plugin) ? plugin[0] : plugin;
    return (
      name !== firebaseApp &&
      name !== firebaseMessaging &&
      name !== withDriverFirebaseApp.name
    );
  });
  if (config.ios?.googleServicesFile || config.android?.googleServicesFile) {
    plugins.push(withDriverFirebaseApp);
  }
  // RNFirebase's messaging plugin only registers an Android manifest mod.
  if (config.android?.googleServicesFile) plugins.push(firebaseMessaging);
  return plugins as DriverPlugins;
}

export default function driverAppConfig(
  context?: Partial<ConfigContext>,
): ExpoConfig {
  const androidKey = process.env.GOOGLE_MAPS_ANDROID_KEY?.trim();
  const iosKey = process.env.GOOGLE_MAPS_IOS_KEY?.trim();
  const requireLiveMap =
    process.env.DRTS_REQUIRE_LIVE_MAP?.trim().toLowerCase() === "true";
  const reviewBaseUrl =
    process.env.EXPO_PUBLIC_REVIEW_BASE_PATH === "/review-driver"
      ? "/review-driver"
      : "";

  if (requireLiveMap && (!androidKey || !iosKey)) {
    throw new Error(
      "GOOGLE_MAPS_ANDROID_KEY and GOOGLE_MAPS_IOS_KEY are required for live driver map builds.",
    );
  }

  const baseConfig: ExpoConfig = {
    ...staticConfig,
    ...(context?.config ?? {}),
    extra: {
      ...(staticConfig.extra as Record<string, unknown> | undefined),
      ...((context?.config?.extra as Record<string, unknown> | undefined) ??
        {}),
    },
  };
  const configuredExtra = (baseConfig.extra ?? {}) as {
    apiBaseUrl?: string;
    [key: string]: unknown;
  };
  const apiBaseUrl = resolveConfiguredApiBaseUrl(
    process.env.EXPO_PUBLIC_API_URL,
    typeof configuredExtra.apiBaseUrl === "string"
      ? configuredExtra.apiBaseUrl
      : undefined,
    (staticConfig.extra as { apiBaseUrl?: string } | undefined)?.apiBaseUrl,
  );

  const android = { ...baseConfig.android };
  const ios = { ...baseConfig.ios };
  const androidFile = configuredDriverGoogleServicesFile(
    process.env.DRIVER_GOOGLE_SERVICES_ANDROID_FILE,
    (contents) => matchesAndroidApp(contents, android.package),
  );
  const iosFile = configuredDriverGoogleServicesFile(
    process.env.DRIVER_GOOGLE_SERVICES_IOS_FILE,
    (contents) => matchesIosApp(contents, ios.bundleIdentifier),
  );
  // Remove inherited paths when a previously configured file disappears.
  if (androidFile) android.googleServicesFile = androidFile;
  else delete android.googleServicesFile;
  if (iosFile) ios.googleServicesFile = iosFile;
  else delete ios.googleServicesFile;

  if (ios.googleServicesFile) {
    ios.entitlements = {
      "aps-environment": "development",
      ...ios.entitlements,
    };
    ios.infoPlist = {
      ...ios.infoPlist,
      UIBackgroundModes: remoteNotificationModes(
        ios.infoPlist?.UIBackgroundModes,
      ),
    };
  } else if (
    baseConfig.ios?.googleServicesFile &&
    baseConfig.extra?.driverNativeNotifications?.iosConfigured
  ) {
    // A previously resolved config may be passed back after the file is gone.
    // Drop only push defaults, never a production signing entitlement.
    if (ios.entitlements?.["aps-environment"] === "development") {
      ios.entitlements = { ...ios.entitlements };
      delete ios.entitlements["aps-environment"];
    }
    if (ios.infoPlist?.UIBackgroundModes) {
      ios.infoPlist = {
        ...ios.infoPlist,
        UIBackgroundModes: ios.infoPlist.UIBackgroundModes.filter(
          (mode: string) => mode !== "remote-notification",
        ),
      };
    }
  }
  if (androidKey) {
    android.config = { ...android.config, googleMaps: { apiKey: androidKey } };
  }
  if (iosKey) {
    ios.config = { ...ios.config, googleMapsApiKey: iosKey };
  }

  return {
    ...baseConfig,
    android,
    ios,
    plugins: driverPlugins({ ...baseConfig, android, ios }),
    ...(reviewBaseUrl
      ? { experiments: { ...baseConfig.experiments, baseUrl: reviewBaseUrl } }
      : {}),
    extra: {
      ...configuredExtra,
      apiBaseUrl,
      driverNativeNotifications: {
        iosConfigured: Boolean(ios.googleServicesFile),
        androidConfigured: Boolean(android.googleServicesFile),
      },
    },
  };
}

// CocoaPods needs the signing inputs in place before Xcode plans the build.
// Keep the shared project files intact, including any existing APS choice.
export function prepareDriverIosPush(output: string, enabled: boolean) {
  const source = join(__dirname, "ios", "DRTSDriverApp");
  const info = "Info.plist";
  const entitlements = "DRTSDriverApp.entitlements";
  mkdirSync(output, { recursive: true });
  if (enabled) {
    const plist = expoPlist();
    const metadata = plist.parse(readFileSync(join(source, info), "utf8"));
    const signing = plist.parse(
      readFileSync(join(source, entitlements), "utf8"),
    );
    metadata.UIBackgroundModes = remoteNotificationModes(
      metadata.UIBackgroundModes,
    );
    signing["aps-environment"] ??= "$(DRTS_APS_ENVIRONMENT)";
    writeFileSync(join(output, info), plist.build(metadata));
    writeFileSync(join(output, entitlements), plist.build(signing));
  } else {
    for (const file of [info, entitlements]) {
      copyFileSync(join(source, file), join(output, file));
    }
  }
  writeFileSync(join(output, "enabled"), String(enabled));
}

// Xcode may reuse a previous app bundle. Never leave an old plist behind or
// ship a registration flag that disagrees with the installed native modules.
export function bundleDriverIosPush(inputs: string, resources: string) {
  const file = driverAppConfig().ios?.googleServicesFile;
  const destination = join(resources, "GoogleService-Info.plist");
  if (!file) rmSync(destination, { force: true });
  if (readFileSync(join(inputs, "enabled"), "utf8") !== String(Boolean(file))) {
    throw new Error(
      "Driver push configuration changed. Run pod install again.",
    );
  }
  if (file) copyFileSync(resolve(__dirname, file), destination);
}
