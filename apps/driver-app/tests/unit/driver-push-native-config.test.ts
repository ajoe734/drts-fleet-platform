import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { getConfig, type ExpoConfig } from "expo/config";
import {
  AndroidConfig,
  IOSConfig,
  type ExportedConfig,
} from "expo/config-plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import driverAppConfig from "../../app.config";

const appRoot = resolve(__dirname, "../..");
const messaging = "@react-native-firebase/messaging";
const source = (file: string) => readFileSync(join(appRoot, file), "utf8");
const appRequire = createRequire(__filename);
const expoRequire = createRequire(appRequire.resolve("expo/package.json"));
const plistParser = createRequire(expoRequire.resolve("@expo/config-plugins"))(
  "@expo/plist",
).default;

function runNode(...args: string[]) {
  return execFileSync(process.execPath, args, {
    cwd: appRoot,
    encoding: "utf8",
    stdio: "pipe",
    timeout: 15_000,
  }).trim();
}

// Run the Node lookup from the committed project, without invoking Gradle.
function androidBuildInput() {
  const gradle = source("android/build.gradle");
  const script = gradle.match(
    /commandLine\("node", "--print", "([^"]+googleServicesFile[^"]+)"\)/,
  )?.[1];
  expect(script).toBeDefined();
  return runNode("--print", script!);
}

// Run the actual Node expressions in the Podfile, then the app target's shell
// phase in a disposable build directory. No pod install, Xcode, or local .env.
function iosBuild(directory: string) {
  const podfile = source("ios/Podfile");
  const resolver = podfile.match(/resolver = "([^"]+iosConfigured)"/)?.[1];
  const prepare = podfile.match(
    /prepare = "([^"]+prepareDriverIosPush[^"]+)"/,
  )?.[1];
  const project = IOSConfig.XcodeUtils.getPbxproj(appRoot);
  const target = project.getFirstTarget().firstTarget;
  const phases = project.hash.project.objects.PBXShellScriptBuildPhase;
  const phase = target.buildPhases
    .map(({ value }: { value: string }) => phases[value])
    .find(
      (entry: { name: string } | undefined) =>
        entry?.name === '"Configure driver push"',
    );
  const projectDir = join(directory, "ios");
  const resources = join(directory, "Driver App.app");
  const inputs = join(projectDir, "Pods/DRTSDriverPush");
  mkdirSync(projectDir);
  mkdirSync(resources);
  writeFileSync(
    join(projectDir, ".xcode.env"),
    "export NODE_BINARY=$(command -v node)\n",
  );
  symlinkSync(join(appRoot, "app.config.ts"), join(directory, "app.config.ts"));
  symlinkSync(
    resolve(appRoot, "../../node_modules"),
    join(directory, "node_modules"),
    "dir",
  );
  return {
    projectDir,
    inputs,
    configurations: IOSConfig.XcodeUtils.getBuildConfigurationsForListId(
      project,
      target.buildConfigurationList,
    ),
    bundled: join(resources, "GoogleService-Info.plist"),
    install() {
      const enabled = runNode("--print", resolver!);
      runNode("--require", "tsx/cjs", "--eval", prepare!, inputs, enabled);
      return JSON.parse(enabled);
    },
    bundle() {
      execFileSync(phase.shellPath, ["-c", JSON.parse(phase.shellScript)], {
        env: {
          ...process.env,
          PROJECT_DIR: projectDir,
          PODS_ROOT: join(projectDir, "Pods"),
          TARGET_BUILD_DIR: directory,
          UNLOCALIZED_RESOURCES_FOLDER_PATH: "Driver App.app",
        },
        stdio: "pipe",
        timeout: 15_000,
      });
    },
  };
}

describe("driver native push configuration", () => {
  let directory: string;
  let androidFile: string;
  let iosFile: string;

  beforeEach(() => {
    vi.stubEnv("EXPO_NO_DOTENV", "1");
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
    expect(androidBuildInput()).toBe(androidFile);
  });

  it("disables auto-init and collection in the RNFirebase libraries that own the placeholders", async () => {
    const root = source("android/build.gradle");
    const app = source("android/app/build.gradle");
    expect(androidBuildInput()).toBe("");
    expect(app).not.toContain(
      "manifestPlaceholders.firebaseJsonAutoInitEnabled",
    );
    expect(root).toMatch(
      /ext\.driverGoogleServicesFile = providers\.exec \{\s+workingDir\(rootDir\.parentFile\)/,
    );
    expect(app).toContain(
      "def driverGoogleServicesFile = rootProject.ext.driverGoogleServicesFile",
    );
    // React's root plugin can trigger :app evaluation. Register the library
    // hooks first, before AGP resolves each library's own manifest.
    const reactPlugin = root.indexOf(
      'apply plugin: "com.facebook.react.rootproject"',
    );
    expect(reactPlugin).toBeGreaterThan(0);
    const disabled = root
      .slice(0, reactPlugin)
      .match(
        /if \(!rootProject\.ext\.driverGoogleServicesFile\) \{([\s\S]+?)\n\}/,
      )?.[1];
    expect(disabled).toContain("subprojects { library ->");
    expect(disabled).toContain(
      "disabledPlaceholders[library.name.replaceFirst('^@', '')]",
    );
    expect(disabled).toContain(
      "library.pluginManager.withPlugin('com.android.library')",
    );
    expect(disabled).toMatch(
      /library\.androidComponents\.finalizeDsl \{ dsl ->\s+dsl\.defaultConfig\.manifestPlaceholders\[placeholder\] = 'false'/,
    );
    for (const [name, metadata] of [
      ["messaging", "firebase_messaging_auto_init_enabled"],
      ["app", "app_data_collection_default_enabled"],
    ]) {
      const moduleRoot = dirname(
        appRequire.resolve(`@react-native-firebase/${name}/package.json`),
      );
      const { manifest } =
        await AndroidConfig.Manifest.readAndroidManifestAsync(
          join(moduleRoot, "android/src/main/AndroidManifest.xml"),
        );
      const entry = manifest.application?.[0]?.["meta-data"]?.find(
        ({ $ }) => $["android:name"] === metadata,
      );
      const placeholder =
        entry?.$["android:value"]?.match(/^\$\{(\w+)\}$/)?.[1];
      expect(placeholder).toBeDefined();
      expect(disabled).toContain(
        `'react-native-firebase_${name}': '${placeholder}'`,
      );
    }
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", androidFile);
    expect(androidBuildInput()).toBe(androidFile);
  }, 30_000);

  it("selects only the first matching client for the committed Android variants", () => {
    const gradle = source("android/app/build.gradle");
    expect(gradle).toMatch(
      /if \(driverGoogleServicesFile\) \{\s+apply plugin: 'com.google.gms.google-services'/,
    );
    expect(gradle).toContain("googleServicesJsonFiles.set([servicesJson])");
    expect(androidBuildInput()).toBe("");
    const json = relative(appRoot, androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", json);
    const data = JSON.parse(readFileSync(androidFile, "utf8"));
    data.client.unshift({
      client_info: { android_client_info: { package_name: "test.other" } },
    });
    writeFileSync(androidFile, JSON.stringify(data));
    expect(androidBuildInput()).toBe(androidFile);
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
    "wires Expo and committed native inputs only for configured platforms (Android $android, iOS $ios)",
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
      expect(driverAppConfig({ config }).plugins).toEqual(
        driverAppConfig().plugins,
      );
      expect(androidBuildInput()).toBe(android ? androidFile : "");
      const build = iosBuild(directory);
      expect(build.install()).toBe(ios);
      build.bundle();
      expect(existsSync(build.bundled)).toBe(ios);
      if (ios) {
        expect(readFileSync(build.bundled)).toEqual(readFileSync(iosFile));
      }

      const configs = build.configurations;
      expect(configs.map(([, item]) => item.name)).toEqual([
        "Debug",
        "Release",
      ]);
      for (const [, { name, buildSettings }] of configs) {
        const readInput = (setting: string) => {
          const path = buildSettings['"' + setting + '[sdk=iphone*]"'];
          return plistParser.parse(
            readFileSync(join(build.projectDir, path), "utf8"),
          );
        };
        const info = plistParser.parse(source("ios/DRTSDriverApp/Info.plist"));
        const signing = plistParser.parse(
          source("ios/DRTSDriverApp/DRTSDriverApp.entitlements"),
        );
        expect(signing["aps-environment"]).toBeUndefined();
        expect(info.UIBackgroundModes).toEqual(["location", "fetch"]);
        if (ios) {
          info.UIBackgroundModes.push("remote-notification");
          signing["aps-environment"] = "$(DRTS_APS_ENVIRONMENT)";
          expect(buildSettings.DRTS_APS_ENVIRONMENT).toBe(
            name === "Debug" ? "development" : "production",
          );
        }
        expect(readInput("INFOPLIST_FILE")).toEqual(info);
        expect(readInput("CODE_SIGN_ENTITLEMENTS")).toEqual(signing);
      }
    },
    60_000,
  );

  it("requires CocoaPods to propagate both resolver and signing input failures", () => {
    const build = iosBuild(directory);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", iosFile);
    expect(build.install()).toBe(true);

    // Exercise both Node failures without invoking pod install. A failed
    // disable can leave the previous enabled marker in the Pods directory.
    vi.stubEnv("DRTS_REQUIRE_LIVE_MAP", "true");
    expect(() => build.install()).toThrow(/GOOGLE_MAPS_ANDROID_KEY/);
    vi.stubEnv("DRTS_REQUIRE_LIVE_MAP", "false");
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", undefined);
    const info = join(build.inputs, "Info.plist");
    rmSync(info);
    mkdirSync(info);
    expect(() => build.install()).toThrow(/EISDIR/);
    expect(readFileSync(join(build.inputs, "enabled"), "utf8")).toBe("true");
    expect(() => build.bundle()).toThrow(/Run pod install again/);

    const podfile = source("ios/Podfile");
    expect
      .soft(podfile)
      .toContain(
        "Pod::Executable.execute_command('node', ['--print', resolver], true)",
      );
    expect
      .soft(podfile)
      .toContain(
        "Pod::Executable.execute_command('node', ['--require', 'tsx/cjs', '--eval', prepare, output.to_s, driver_push_enabled.to_s], true)",
      );
  }, 30_000);

  it("links the Firebase pods only with iOS configuration and initializes before React", () => {
    const podfile = source("ios/Podfile");
    expect(podfile).toMatch(
      /if driver_push_enabled\s+\$RNFirebaseAsStaticFramework = true\s+use_frameworks! :linkage => :static/,
    );
    expect(podfile).toMatch(
      /@react-native-firebase\/app @react-native-firebase\/messaging[\s\S]+else\s+modules\[:ios_packages\]\.reject![^\n]+firebase_packages\.include\?[\s\S]+link_native_modules!\(modules\)/,
    );
    const delegate = source("ios/DRTSDriverApp/AppDelegate.swift");
    expect(delegate).toMatch(
      /#if canImport\(FirebaseCore\)\s+import FirebaseCore/,
    );
    expect(delegate).toMatch(
      /Bundle.main.url\(forResource: "GoogleService-Info", withExtension: "plist"\) != nil,\s+FirebaseApp.app\(\) == nil \{\s+FirebaseApp.configure\(\)[\s\S]+factory.startReactNative/,
    );
  });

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
    const build = iosBuild(directory);
    expect(build.install()).toBe(true);
    build.bundle();
    expect(existsSync(build.bundled)).toBe(true);
    rmSync(androidFile);
    rmSync(iosFile);
    expect(androidBuildInput()).toBe("");
    expect(() => build.bundle()).toThrow(/Run pod install again/);
    expect(existsSync(build.bundled)).toBe(false);
    expect(build.install()).toBe(false);
    build.bundle();
    expect(existsSync(build.bundled)).toBe(false);
    const config = driverAppConfig({ config: previous });
    expect(config.extra?.driverNativeNotifications).toEqual({
      androidConfigured: false,
      iosConfigured: false,
    });
    expect(config.android).not.toHaveProperty("googleServicesFile");
    expect(config.ios).not.toHaveProperty("googleServicesFile");
    expect(config.plugins).toEqual(driverAppConfig().plugins);
    expect(config.ios?.entitlements?.["aps-environment"]).toBeUndefined();
    expect(config.ios?.infoPlist?.UIBackgroundModes).toEqual(["location"]);
    expect(previous.ios?.entitlements?.["aps-environment"]).toBe("development");
  }, 60_000);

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

  it("leaves iOS unlinked for a foreign plist while keeping the valid Android input", () => {
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_ANDROID_FILE", androidFile);
    vi.stubEnv("DRIVER_GOOGLE_SERVICES_IOS_FILE", iosFile);
    const plist = readFileSync(iosFile, "utf8");
    writeFileSync(
      iosFile,
      plist.replace("com.cctechsupport.drts.driver", "test.other"),
    );
    const build = iosBuild(directory);
    expect(build.install()).toBe(false);
    build.bundle();
    expect(existsSync(build.bundled)).toBe(false);
    expect(androidBuildInput()).toBe(androidFile);
    writeFileSync(iosFile, plist);
    expect(() => build.bundle()).toThrow(/Run pod install again/);
    expect(existsSync(build.bundled)).toBe(false);
  }, 30_000);
});
