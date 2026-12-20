import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import driverAppConfig from "../../app.config";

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
    expect.soft(config.ios?.infoPlist?.UIBackgroundModes).toContain(
      "remote-notification",
    );
  });
});
