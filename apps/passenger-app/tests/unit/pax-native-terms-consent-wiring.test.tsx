import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "SafeAreaView",
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: 0 },
  View: "View",
  ScrollView: "ScrollView",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Modal: "Modal",
  Switch: "Switch",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(styles: T) => styles },
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("react-native-maps", () => ({
  default: "NativeMapView",
  Marker: "NativeMapMarker",
  PROVIDER_GOOGLE: "google",
}));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => {}),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(async () => ({ type: "cancel" })),
}));
const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => true) }));
vi.mock("expo-linking", () => linking);
vi.mock("expo-modules-core", () => ({
  uuid: { v4: vi.fn(() => "pax-terms-consent-request") },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: { uri: "file:///pax-terms-consent-cache" } },
  File: vi.fn(),
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => false),
  shareAsync: vi.fn(async () => {}),
}));

import { createNativePassengerBootstrap } from "../../lib/bootstrap";
import { readNativePassengerBootstrapConfig } from "../../lib/config";
import { NativePassengerRuntime } from "../../lib/native-passenger-runtime";
import { PassengerAccountScreen } from "../../components/account/passenger-account-screen";
import {
  NativePassengerSession,
  PassengerClient,
  PassengerNativeAuthClient,
  createNativePassengerFetch,
  type FetchOptions,
  type FetchResponse,
  type PassengerAccount,
} from "@drts/passenger-client";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const renderers: any[] = [];
afterEach(async () => {
  await act(() => {
    for (const r of renderers.splice(0)) r.unmount();
  });
  linking.openURL.mockClear();
});

const CONFIGURED = {
  baseUrl: "https://pax-terms-consent.example.invalid",
  callbackUri: "drtspassenger://auth/callback",
};

describe("readNativePassengerBootstrapConfig: configured-mode legal policy source", () => {
  function env(extra: Partial<Record<string, string>> = {}) {
    return {
      mode: "configured",
      apiBaseUrl: CONFIGURED.baseUrl,
      callbackUri: CONFIGURED.callbackUri,
      termsUrl: "https://legal.example.invalid/terms",
      privacyUrl: "https://legal.example.invalid/privacy",
      termsVersion: "terms-v1",
      privacyVersion: "privacy-v1",
      ...extra,
    };
  }

  it("omits policy (the pre-fix gap) when any of the four legal fields is absent", () => {
    for (const missing of [
      "termsUrl",
      "privacyUrl",
      "termsVersion",
      "privacyVersion",
    ] as const) {
      const result = readNativePassengerBootstrapConfig(
        env({ [missing]: undefined }),
      );
      expect(result).toEqual({
        mode: "configured",
        baseUrl: CONFIGURED.baseUrl,
        callbackUri: CONFIGURED.callbackUri,
      });
    }
  });

  it("wires the trimmed legal policy url/version once all four fields are configured", () => {
    const result = readNativePassengerBootstrapConfig(
      env({
        termsUrl: "  https://legal.example.invalid/terms  ",
        privacyUrl: "  https://legal.example.invalid/privacy  ",
        termsVersion: "  terms-v1  ",
        privacyVersion: "  privacy-v1  ",
      }),
    );
    expect(result).toEqual({
      mode: "configured",
      baseUrl: CONFIGURED.baseUrl,
      callbackUri: CONFIGURED.callbackUri,
      policy: {
        termsUrl: "https://legal.example.invalid/terms",
        privacyUrl: "https://legal.example.invalid/privacy",
        termsVersion: "terms-v1",
        privacyVersion: "privacy-v1",
      },
    });
  });

  it("reflects a legal policy version update on the next read without any other config change", () => {
    const before = readNativePassengerBootstrapConfig(env());
    expect(before).toMatchObject({
      policy: { termsVersion: "terms-v1", privacyVersion: "privacy-v1" },
    });
    const after = readNativePassengerBootstrapConfig(
      env({ termsVersion: "terms-v2", privacyVersion: "privacy-v2" }),
    );
    expect(after).toMatchObject({
      policy: { termsVersion: "terms-v2", privacyVersion: "privacy-v2" },
    });
  });
});

describe("createNativePassengerBootstrap: configured-mode runtime receives the actual legal policy", () => {
  it("starts the actual runtime without a policy option when the bootstrap config omits one (the pre-fix gap)", () => {
    const { runtime } = createNativePassengerBootstrap({
      mode: "configured",
      ...CONFIGURED,
    });
    expect(runtime).toBeInstanceOf(NativePassengerRuntime);
    expect(runtime.options.policy).toBeUndefined();
  });

  it("wires policy.termsVersion/privacyVersion and an onOpen that opens the configured legal URLs", async () => {
    const { runtime } = createNativePassengerBootstrap({
      mode: "configured",
      ...CONFIGURED,
      policy: {
        termsUrl: "https://legal.example.invalid/terms",
        privacyUrl: "https://legal.example.invalid/privacy",
        termsVersion: "terms-v3",
        privacyVersion: "privacy-v4",
      },
    });
    expect(runtime.options.policy).toMatchObject({
      termsVersion: "terms-v3",
      privacyVersion: "privacy-v4",
    });
    await runtime.options.policy?.onOpen("terms");
    await runtime.options.policy?.onOpen("privacy");
    expect(linking.openURL.mock.calls).toEqual([
      ["https://legal.example.invalid/terms"],
      ["https://legal.example.invalid/privacy"],
    ]);
  });
});

describe("PassengerAccountScreen: explicit prompt instead of silently skipping missing legal policy configuration", () => {
  const account: PassengerAccount = {
    drtsPassengerId: "pax-terms-consent-fixture",
    displayName: "示意乘客",
    contactPhone: "+886900000000",
    contactPhoneVerified: false,
    contactConsent: false,
    status: "active",
    createdAt: "2026-12-09T00:00:00Z",
  };
  function reply(status: number, data: unknown): FetchResponse {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => data,
    };
  }
  function screen(mode: "configured" | "demo", policy?: unknown) {
    const origin = "https://pax-terms-consent-api.example.invalid";
    const fetchFn = async (
      url: string,
      options?: FetchOptions,
    ): Promise<FetchResponse> => {
      if (url.endsWith("/auth/providers"))
        return reply(200, { data: { providers: ["email"] } });
      if (url.endsWith("/me"))
        return reply(200, { data: { account } });
      throw new Error(`Unexpected fixture HTTP route: ${url}`);
    };
    const auth = new PassengerNativeAuthClient({ baseUrl: origin, fetchFn });
    const store = {
      read: vi.fn(async () => ({
        accessToken: "fixture-access",
        refreshToken: "fixture-refresh",
      })),
      write: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
    };
    const session = new NativePassengerSession(auth, store);
    const passenger = new PassengerClient({
      baseUrl: origin,
      fetchFn: createNativePassengerFetch({ baseUrl: origin, fetchFn, session }),
    });
    return { passenger, session };
  }
  async function mount(mode: "configured" | "demo", policy?: unknown) {
    const { passenger, session } = screen(mode);
    let r: any;
    await act(async () => {
      r = create(
        <PassengerAccountScreen
          passenger={passenger}
          session={session}
          mode={mode}
          onSignedOut={vi.fn()}
          {...(policy ? { policy } : {})}
        />,
      );
    });
    renderers.push(r);
    return r;
  }
  function present(r: any, id: string) {
    return r.root.findAllByProps({ testID: id }).length > 0;
  }

  it("shows an explicit alert and no consent controls in configured mode with no policy configured (the pre-fix silent gap)", async () => {
    const r = await mount("configured");
    expect(present(r, "account-policy-unavailable")).toBe(true);
    expect(
      r.root.findByProps({ testID: "account-policy-unavailable" }).props
        .accessibilityRole,
    ).toBe("alert");
    expect(present(r, "account-open-terms")).toBe(false);
    expect(present(r, "account-save-policy")).toBe(false);
  });

  it("hides the missing-policy alert in demo mode, which never carries a legal policy", async () => {
    const r = await mount("demo");
    expect(present(r, "account-policy-unavailable")).toBe(false);
  });

  it("hides the missing-policy alert and shows the actual consent controls once policy is configured", async () => {
    const onOpen = vi.fn();
    const r = await mount("configured", {
      termsVersion: "terms-v1",
      privacyVersion: "privacy-v1",
      onOpen,
    });
    expect(present(r, "account-policy-unavailable")).toBe(false);
    expect(present(r, "account-open-terms")).toBe(true);
  });
});
