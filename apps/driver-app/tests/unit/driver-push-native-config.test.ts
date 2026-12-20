import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { getConfig, type ExpoConfig } from "expo/config";
import type { ExportedConfig } from "expo/config-plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import driverAppConfig from "../../app.config";

const appRoot = resolve(__dirname, "../..");
const messaging = "@react-native-firebase/messaging";
const source = (file: string) => readFileSync(join(appRoot, file), "utf8");

// Run the Node lookup from the committed project, without invoking Gradle.
function androidBuildInput() {
  const gradle = source("android/app/build.gradle");
  const script = gradle.match(
    /commandLine\("node", "--print", "([^"]+googleServicesFile[^"]+)"\)/,
  )?.[1];
  expect(script).toBeDefined();
  return execFileSync(process.execPath, ["--print", script!], {
    cwd: appRoot,
    encoding: "utf8",
    timeout: 15_000,
  }).trim();
}

describe("driver native push configuration", () => {
  let directory: string;
  let androidFile: string;
  let iosFile: string;

  beforeEach(() => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", undefined);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", undefined);
    vi.stubEnv("DRTS_REQUIRE_LIVE_MAP", "false");
    vi.stubEnv("GOOGLE_MAPS_ANDROID_KEY", undefined);
    vi.stubEnv("GOOGLE_MAPS_IOS_KEY", undefined);
    vi.stubEnv("EXPO_PUBLIC_API_URL", undefined);
    vi.stubEnv("EXPO_PUBLIC_REVIEW_BASE_PATH", undefined);
    directory = mkdtempSync(join(tmpdir(), "driver-push-"));
    androidFile = join(directory, "google-services.json");
    iosFile = join(directory, "GoogleService-Info.plist");
    const appId = "com.cctechsupport.drts.driver";
    writeFileSync(
      androidFile,
      JSON.stringify({
        project_info: { project_number: "123456789", project_id: "fixture" },
        client: [
          {
            client_info: {
              mobilesdk_app_id: "1:123456789:android:abcdef1234567890",
              android_client_info: { package_name: appId },
            },
            api_key: [{ current_key: "fixture-android-key" }],
          },
        ],
        configuration_version: "1",
      }),
    );
    writeFileSync(
      iosFile,
      `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict>
        <key>BUNDLE_ID</key><string>${appId}</string>
        <key>GOOGLE_APP_ID</key><string>1:123456789:ios:abcdef1234567890</string>
        <key>GCM_SENDER_ID</key><string>123456789</string>
        <key>PROJECT_ID</key><string>fixture</string>
        <key>API_KEY</key><string>fixture-ios-key</string>
      </dict></plist>`,
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("passes both configured files to the native build alongside the registration flags", () => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", ` ${androidFile} `);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", ` ${iosFile} `);
    const config = driverAppConfig();
    expect(config.extra?.driverNativeNotifications).toEqual({
      androidConfigured: true,
      iosConfigured: true,
    });
    expect.soft(config.android?.googleServicesFile).toBe(androidFile);
    expect.soft(config.ios?.googleServicesFile).toBe(iosFile);
    expect.soft(config.ios?.entitlements?.["aps-environment"]).toBeDefined();
    expect
      .soft(config.ios?.infoPlist?.UIBackgroundModes)
      .toContain("remote-notification");
    expect(JSON.stringify(config.extra)).not.toContain("fixture-");
    expect(JSON.stringify(config.extra)).not.toContain(directory);
    expect
      .soft(source("android/build.gradle"))
      .toContain("com.google.gms:google-services:4.4.4");
    expect
      .soft(source("ios/Podfile"))
      .toContain("$RNFirebaseAsStaticFramework = true");
    expect
      .soft(source("ios/DRTSDriverApp/AppDelegate.swift"))
      .toContain("FirebaseApp.configure()");
    expect
      .soft(source("ios/DRTSDriverApp.xcodeproj/project.pbxproj"))
      .toContain("DRTSDriverPush");
    expect(androidBuildInput()).toBe(androidFile);
  });

  it("selects only the first matching client for the committed Android variants", () => {
    const gradle = source("android/app/build.gradle");
    expect(gradle).toMatch(
      /if \(driverGoogleServicesFile\) \{\s+apply plugin: 'com.google.gms.google-services'/,
    );
    expect(gradle).toContain("googleServicesJsonFiles.set([servicesJson])");
    expect(gradle).toContain('firebaseJsonAutoInitEnabled = "false"');
    expect(androidBuildInput()).toBe("");
    const json = relative(appRoot, androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", json);
    const data = JSON.parse(readFileSync(androidFile, "utf8"));
    data.client.unshift({
      client_info: { android_client_info: { package_name: "test.other" } },
    });
    writeFileSync(androidFile, JSON.stringify(data));
    expect(androidBuildInput()).toBe(json);
    data.client[0].client_info.android_client_info.package_name =
      data.client[1].client_info.android_client_info.package_name;
    writeFileSync(androidFile, JSON.stringify(data));
    expect(androidBuildInput()).toBe("");
    expect(
      driverAppConfig().extra?.driverNativeNotifications.androidConfigured,
    ).toBe(false);
  }, 30_000);

  it.each([
    { android: false, ios: false },
    { android: true, ios: false },
    { android: false, ios: true },
    { android: true, ios: true },
  ])(
    "registers Expo mods only for configured platforms (Android $android, iOS $ios)",
    ({ android, ios }) => {
      const json = relative(appRoot, androidFile);
      const plist = relative(appRoot, iosFile);
      if (android) vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", json);
      if (ios) vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", plist);

      // Expo loads app.config.ts and registers the installed RNFirebase plugins.
      // No prebuild or filesystem-writing mod is executed.
      const config: ExportedConfig = getConfig(appRoot, {
        isModdedConfig: true,
      }).exp;
      expect(config.extra?.driverNativeNotifications).toEqual({
        androidConfigured: android,
        iosConfigured: ios,
      });
      expect(config.android?.googleServicesFile).toBe(
        android ? json : undefined,
      );
      expect(config.ios?.googleServicesFile).toBe(ios ? plist : undefined);
      expect(config.plugins?.includes(messaging)).toBe(android);
      expect(config._internal?.pluginHistory?.[messaging]?.version).toBe(
        android ? "23.8.8" : undefined,
      );
      expect(Boolean(config.mods?.android?.projectBuildGradle)).toBe(android);
      expect(Boolean(config.mods?.android?.appBuildGradle)).toBe(android);
      expect(Boolean(config.mods?.android?.dangerous)).toBe(android);
      expect(Boolean(config.mods?.ios?.dangerous)).toBe(ios);
      expect(Boolean(config.mods?.ios?.xcodeproj)).toBe(ios);
      expect(config.ios?.entitlements?.["aps-environment"]).toBe(
        ios ? "development" : undefined,
      );
      expect(config.ios?.infoPlist?.UIBackgroundModes).toEqual(
        ios ? ["location", "remote-notification"] : ["location"],
      );
    },
  );

  it("preserves Maps, links, signing, plugin options and background modes across repeated resolution", () => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", iosFile);
    vi.stubEnv("DRTS_REQUIRE_LIVE_MAP", "true");
    vi.stubEnv("GOOGLE_MAPS_ANDROID_KEY", " fixture-android-map ");
    vi.stubEnv("GOOGLE_MAPS_IOS_KEY", " fixture-ios-map ");
    vi.stubEnv("EXPO_PUBLIC_REVIEW_BASE_PATH", "/review-driver");
    const original = driverAppConfig();
    const config: ExpoConfig = {
      ...original,
      plugins: [
        ...(original.plugins ?? []),
        [messaging, {}],
        "@react-native-firebase/app",
      ],
      ios: {
        ...original.ios,
        entitlements: {
          "aps-environment": "production",
          "keychain-access-groups": ["fixture-group"],
        },
        infoPlist: {
          UIBackgroundModes: ["location", "fetch"],
          LSApplicationQueriesSchemes: ["comgooglemaps"],
        },
      },
      extra: { ...original.extra, eas: { projectId: "fixture-project" } },
    };
    const first = driverAppConfig({ config });
    const second = driverAppConfig({ config: first });
    expect(second).toEqual(first);
    expect(second.plugins).toEqual(original.plugins);
    expect(second.android?.permissions).toContain("ACCESS_BACKGROUND_LOCATION");
    expect(second.android?.intentFilters).toEqual(
      original.android?.intentFilters,
    );
    expect(second.android?.config?.googleMaps?.apiKey).toBe(
      "fixture-android-map",
    );
    expect(second.ios?.config?.googleMapsApiKey).toBe("fixture-ios-map");
    expect(second.ios?.associatedDomains).toContain(
      "applinks:api.smarttransport.tw",
    );
    expect(second.ios?.entitlements).toEqual(config.ios?.entitlements);
    expect(second.ios?.infoPlist).toEqual({
      UIBackgroundModes: ["location", "fetch", "remote-notification"],
      LSApplicationQueriesSchemes: ["comgooglemaps"],
    });
    expect(config.ios?.infoPlist?.UIBackgroundModes).toEqual([
      "location",
      "fetch",
    ]);
    expect(second.experiments?.baseUrl).toBe("/review-driver");
    expect(second.extra?.eas).toEqual({ projectId: "fixture-project" });
  });

  it("removes stale push settings when files disappear, without losing location", () => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", iosFile);
    const previous = driverAppConfig();
    rmSync(androidFile);
    rmSync(iosFile);
    const config = driverAppConfig({ config: previous });
    expect(config.extra?.driverNativeNotifications).toEqual({
      androidConfigured: false,
      iosConfigured: false,
    });
    expect(config.android?.googleServicesFile).toBeUndefined();
    expect(config.ios?.googleServicesFile).toBeUndefined();
    expect(config.plugins).toEqual(driverAppConfig().plugins);
    expect(config.ios?.entitlements?.["aps-environment"]).toBeUndefined();
    expect(config.ios?.infoPlist?.UIBackgroundModes).toEqual(["location"]);
    expect(previous.ios?.entitlements?.["aps-environment"]).toBe("development");
  });

  it("rejects blank paths, directories, malformed files and files for another app", () => {
    const disabled = driverAppConfig();
    for (const path of ["  ", directory]) {
      vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", path);
      vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", path);
      expect(driverAppConfig()).toEqual(disabled);
    }
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", iosFile);
    const other = driverAppConfig({
      config: {
        ...disabled,
        android: { ...disabled.android, package: "test.other" },
        ios: { ...disabled.ios, bundleIdentifier: "test.other" },
      },
    });
    expect(other.extra?.driverNativeNotifications).toEqual(
      disabled.extra?.driverNativeNotifications,
    );
    expect(other.plugins).toEqual(disabled.plugins);
    writeFileSync(androidFile, "not json");
    expect(driverAppConfig().extra?.driverNativeNotifications).toEqual({
      androidConfigured: false,
      iosConfigured: true,
    });
    writeFileSync(iosFile, "not a plist");
    expect(driverAppConfig()).toEqual(disabled);
  });
});
