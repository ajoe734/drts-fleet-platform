import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NativePassengerSession,
  PassengerClient,
  PassengerNativeAuthClient,
  createNativePassengerFetch,
  type FetchOptions,
  type FetchResponse,
  type NativePassengerTokenPair,
  type PassengerAccount,
} from "@drts/passenger-client";

// External platform/IO boundaries simulated; production config, bootstrap,
// runtime, application, account screen, and passenger SDK execute directly.
const external = vi.hoisted(() => ({
  expoConfig: {} as Record<string, unknown>,
  openURL: vi.fn<(_url: string) => Promise<void>>(async () => {}),
  stored: null as string | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "18.0" },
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
vi.mock("expo-constants", () => ({
  default: {
    get expoConfig() {
      return external.expoConfig;
    },
  },
}));
vi.mock("expo-linking", () => ({ openURL: external.openURL }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => external.stored),
  setItemAsync: vi.fn(async (_key: string, value: string) => {
    external.stored = value;
  }),
  deleteItemAsync: vi.fn(async () => {
    external.stored = null;
  }),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(async () => ({ type: "cancel" })),
}));
vi.mock("expo-modules-core", () => ({
  uuid: { v4: vi.fn(() => "policy-test-request") },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: { uri: "file:///policy-cache" } },
  File: vi.fn(),
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => false),
  shareAsync: vi.fn(async () => {}),
}));
vi.mock("react-native-maps", () => ({
  default: "NativeMapView",
  Marker: "NativeMapMarker",
  PROVIDER_GOOGLE: "google",
}));
vi.mock("react-native-webview", () => ({ WebView: "WebView" }));

import passengerAppConfig from "../../app.config";
import { readNativePassengerBootstrapConfig } from "../../lib/config";
import {
  NativePassengerBootstrap,
  createNativePassengerBootstrap,
} from "../../lib/bootstrap";
import {
  PassengerAccountScreen,
  type PassengerAccountScreenProps,
} from "../../components/account/passenger-account-screen";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "https://passenger-api.example.invalid";
const CALLBACK = "drtspassenger://auth/callback";
const TERMS_URL = "https://legal.example.invalid/terms";
const PRIVACY_URL = "https://legal.example.invalid/privacy";
const TERMS_V1 = "2026-10-v1";
const PRIVACY_V1 = "2026-10-v1";
const TERMS_V2 = "2026-12-v2";
const PRIVACY_V2 = "2026-12-v2";

const POLICY_ENV_KEYS = [
  "EXPO_PUBLIC_PASSENGER_MODE",
  "EXPO_PUBLIC_PASSENGER_API_BASE_URL",
  "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
  "EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION",
  "EXPO_PUBLIC_PASSENGER_TERMS_URL",
  "EXPO_PUBLIC_PASSENGER_PRIVACY_URL",
  "EXPO_PUBLIC_PASSENGER_TERMS_VERSION",
  "EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION",
  "EXPO_PUBLIC_TERMS_URL",
  "EXPO_PUBLIC_PRIVACY_URL",
  "EXPO_PUBLIC_TERMS_VERSION",
  "EXPO_PUBLIC_PRIVACY_VERSION",
  "NEXT_PUBLIC_TERMS_URL",
  "NEXT_PUBLIC_PRIVACY_URL",
  "NEXT_PUBLIC_TERMS_VERSION",
  "NEXT_PUBLIC_PRIVACY_VERSION",
] as const;

const mounted: Array<{ unmount(): void }> = [];

async function flush() {
  for (let i = 0; i < 60; ++i) await Promise.resolve();
}

function present(tree: any, testID: string): boolean {
  return tree.root.findAllByProps({ testID }).length > 0;
}

function textOf(tree: any, testID: string): string {
  const node = tree.root.findByProps({ testID });
  const collect = (value: unknown): string => {
    if (typeof value === "string" || typeof value === "number")
      return String(value);
    if (Array.isArray(value)) return value.map(collect).join("");
    if (value && typeof value === "object" && "children" in value)
      return collect((value as { children?: unknown }).children);
    return "";
  };
  return collect(node.children);
}

async function press(tree: any, testID: string) {
  await act(async () => {
    await tree.root.findByProps({ testID }).props.onPress();
    await flush();
  });
}

async function toggle(tree: any, testID: string, value: boolean) {
  await act(async () => {
    await tree.root.findByProps({ testID }).props.onValueChange(value);
    await flush();
  });
}

function configuredBaseEnv() {
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "configured");
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_API_BASE_URL", BASE);
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI", CALLBACK);
}

function stubWebPolicyEnv(
  termsVersion = TERMS_V1,
  privacyVersion = PRIVACY_V1,
  termsUrl = TERMS_URL,
  privacyUrl = PRIVACY_URL,
) {
  vi.stubEnv("NEXT_PUBLIC_TERMS_URL", termsUrl);
  vi.stubEnv("NEXT_PUBLIC_PRIVACY_URL", privacyUrl);
  vi.stubEnv("NEXT_PUBLIC_TERMS_VERSION", termsVersion);
  vi.stubEnv("NEXT_PUBLIC_PRIVACY_VERSION", privacyVersion);
}

function makeAccount(
  overrides: Partial<PassengerAccount> = {},
): PassengerAccount {
  return {
    drtsPassengerId: "pax-consent-test-1",
    displayName: "測試乘客",
    contactPhone: "+886912345678",
    contactPhoneVerified: true,
    contactConsent: false,
    status: "active",
    createdAt: "2026-12-09T00:00:00Z",
    ...overrides,
  };
}

function createServerBoundary(
  initialAccount: PassengerAccount,
  options: {
    failPatch?: boolean;
    omitPersistedVersion?: boolean;
  } = {},
) {
  let account: PassengerAccount = { ...initialAccount };
  const patches: Array<Record<string, unknown>> = [];
  const calls: Array<{ method: string; path: string }> = [];

  const toSnakeAccount = (value: PassengerAccount) => ({
    drts_passenger_id: value.drtsPassengerId,
    display_name: value.displayName,
    contact_phone: value.contactPhone,
    contact_phone_verified: value.contactPhoneVerified,
    contact_consent: value.contactConsent,
    status: value.status,
    created_at: value.createdAt,
    ...(value.termsVersion ? { terms_version: value.termsVersion } : {}),
    ...(value.privacyVersion ? { privacy_version: value.privacyVersion } : {}),
  });

  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, path: url.pathname });

      const jsonReply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url.pathname === "/api/passenger-app/auth/providers") {
        return jsonReply(200, { data: { providers: ["email"] } });
      }
      if (url.pathname === "/api/passenger-app/me" && method === "GET") {
        return jsonReply(200, { data: { account: toSnakeAccount(account) } });
      }
      if (url.pathname === "/api/passenger-app/me" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        patches.push(body);
        if (options.failPatch) {
          return jsonReply(503, {
            error: { code: "unavailable", message: "暫時無法更新" },
          });
        }
        if (!options.omitPersistedVersion) {
          account = {
            ...account,
            ...(typeof body.termsVersion === "string"
              ? { termsVersion: body.termsVersion }
              : {}),
            ...(typeof body.privacyVersion === "string"
              ? { privacyVersion: body.privacyVersion }
              : {}),
          };
        }
        return jsonReply(200, { data: { account: toSnakeAccount(account) } });
      }
      if (url.pathname === "/api/passenger-app/me/identities") {
        return jsonReply(200, { data: { identities: [] } });
      }
      if (url.pathname === "/api/passenger-app/auth/logout") {
        return jsonReply(200, { data: { success: true } });
      }
      if (url.pathname === "/api/passenger-app/settings") {
        return jsonReply(200, {
          data: { min_lead_time_minutes: 30, require_sms_verification: false },
        });
      }
      if (url.pathname === "/api/passenger-app/fares") {
        return jsonReply(200, {
          data: {
            current_version: {
              version: "fare-v1",
              effective_at: "2023-04-01T00:00:00Z",
              base_fare: 85,
              base_distance_meters: 1250,
              distance_rate: 5,
              distance_increment_meters: 200,
              delay_rate: 5,
              delay_increment_seconds: 60,
              night_surcharge: 20,
              night_surcharge_window_start: "23:00",
              night_surcharge_window_end: "06:00",
              additional_fees: {},
            },
          },
        });
      }
      if (url.pathname === "/api/passenger-app/payment-methods") {
        return jsonReply(200, { data: { methods: [] } });
      }
      return jsonReply(404, { error: { code: "not_found" } });
    },
  );

  return { fetchImpl, patches, calls, currentAccount: () => account };
}

function createAccountScreenFixture(initialAccount: PassengerAccount) {
  let account: PassengerAccount = { ...initialAccount };
  let stored: NativePassengerTokenPair | null = {
    accessToken: "acc-token",
    refreshToken: "ref-token",
  };
  const patches: Array<Record<string, unknown>> = [];

  const fetchFn = async (
    url: string,
    options?: FetchOptions,
  ): Promise<FetchResponse> => {
    const method = (options?.method ?? "GET").toUpperCase();
    const reply = (status: number, data: unknown): FetchResponse => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => data,
    });
    if (url.endsWith("/auth/providers"))
      return reply(200, { data: { providers: ["email"] } });
    if (url.endsWith("/me/identities"))
      return reply(200, { data: { identities: [] } });
    if (url.endsWith("/me") && method === "GET")
      return reply(200, { data: { account } });
    if (url.endsWith("/me") && method === "PATCH") {
      const body = JSON.parse(options?.body ?? "{}") as Record<string, unknown>;
      patches.push(body);
      account = {
        ...account,
        ...(typeof body.termsVersion === "string"
          ? { termsVersion: body.termsVersion }
          : {}),
        ...(typeof body.privacyVersion === "string"
          ? { privacyVersion: body.privacyVersion }
          : {}),
      };
      return reply(200, { data: { account } });
    }
    return reply(404, { error: { code: "not_found" } });
  };

  const store = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (pair: NativePassengerTokenPair) => {
      stored = { ...pair };
    }),
    clear: vi.fn(async () => {
      stored = null;
    }),
  };
  const auth = new PassengerNativeAuthClient({ baseUrl: BASE, fetchFn });
  const session = new NativePassengerSession(auth, store);
  const passenger = new PassengerClient({
    baseUrl: BASE,
    fetchFn: createNativePassengerFetch({ baseUrl: BASE, fetchFn, session }),
  });

  return {
    passenger,
    session,
    patches,
    onSignedOut: vi.fn(),
    onDeleteAccount: vi.fn(async () => {}),
    onAccountChanged: vi.fn(),
  };
}

async function mountBootstrap() {
  let tree: any;
  await act(async () => {
    tree = create(<NativePassengerBootstrap />);
    await flush();
  });
  mounted.push(tree);
  return tree;
}

async function mountAccountScreen(
  fixture: ReturnType<typeof createAccountScreenFixture>,
  props: Partial<PassengerAccountScreenProps> = {},
) {
  let tree: any;
  await act(async () => {
    tree = create(
      <PassengerAccountScreen
        passenger={fixture.passenger}
        session={fixture.session}
        mode="configured"
        onSignedOut={fixture.onSignedOut}
        onDeleteAccount={fixture.onDeleteAccount}
        onAccountChanged={fixture.onAccountChanged}
        {...props}
      />,
    );
    await flush();
  });
  mounted.push(tree);
  return tree;
}

beforeEach(() => {
  external.expoConfig = {};
  external.openURL.mockReset();
  external.openURL.mockResolvedValue(undefined);
  external.stored = null;
  for (const key of POLICY_ENV_KEYS) vi.stubEnv(key, undefined);
});

afterEach(async () => {
  await act(async () => {
    for (const tree of mounted.splice(0)) tree.unmount();
    await flush();
  });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PAX-NATIVE-TERMS-CONSENT-WIRING-20261209: legal policy configuration", () => {
  it("reads shared Web NEXT_PUBLIC_* policy URLs and versions in app.config.ts and config.ts", () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V1);

    const expoConfig = passengerAppConfig();
    expect(expoConfig.extra?.passengerLegalPolicy).toEqual({
      configured: true,
      termsUrl: TERMS_URL,
      privacyUrl: PRIVACY_URL,
      termsVersion: TERMS_V1,
      privacyVersion: PRIVACY_V1,
    });

    const bootstrapConfig = readNativePassengerBootstrapConfig();
    expect(bootstrapConfig).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
      policy: {
        termsUrl: TERMS_URL,
        privacyUrl: PRIVACY_URL,
        termsVersion: TERMS_V1,
        privacyVersion: PRIVACY_V1,
      },
    });
  });

  it("prefers EXPO_PUBLIC_PASSENGER_* overrides over shared Web variables and trims whitespace", () => {
    configuredBaseEnv();
    stubWebPolicyEnv("web-v1", "web-p1");
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_TERMS_URL", `  ${TERMS_URL}/native  `);
    vi.stubEnv(
      "EXPO_PUBLIC_PASSENGER_PRIVACY_URL",
      `  ${PRIVACY_URL}/native  `,
    );
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_TERMS_VERSION", `  ${TERMS_V2}  `);
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION", `  ${PRIVACY_V2}  `);

    const bootstrapConfig = readNativePassengerBootstrapConfig();
    expect(bootstrapConfig).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
      policy: {
        termsUrl: `${TERMS_URL}/native`,
        privacyUrl: `${PRIVACY_URL}/native`,
        termsVersion: TERMS_V2,
        privacyVersion: PRIVACY_V2,
      },
    });
  });

  it("omits policy when any required field is missing or URL is not https", () => {
    configuredBaseEnv();

    // Missing all 4
    expect(passengerAppConfig().extra?.passengerLegalPolicy).toEqual({
      configured: false,
    });
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
    });

    // Partial (missing privacy version)
    vi.stubEnv("NEXT_PUBLIC_TERMS_URL", TERMS_URL);
    vi.stubEnv("NEXT_PUBLIC_PRIVACY_URL", PRIVACY_URL);
    vi.stubEnv("NEXT_PUBLIC_TERMS_VERSION", TERMS_V1);
    expect(passengerAppConfig().extra?.passengerLegalPolicy).toEqual({
      configured: false,
    });
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
    });

    // Non-https URL rejected
    vi.stubEnv("NEXT_PUBLIC_PRIVACY_VERSION", PRIVACY_V1);
    vi.stubEnv(
      "NEXT_PUBLIC_TERMS_URL",
      "http://insecure.example.invalid/terms",
    );
    expect(passengerAppConfig().extra?.passengerLegalPolicy).toEqual({
      configured: false,
    });
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
    });

    // javascript: URL rejected
    vi.stubEnv("NEXT_PUBLIC_TERMS_URL", "javascript:alert(1)");
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
    });
  });
});

describe("PAX-NATIVE-TERMS-CONSENT-WIRING-20261209: configured bootstrap wiring & consent gate", () => {
  it("wires configured policy into NativePassengerRuntime via config or expoConfig.extra and opens URLs with expo-linking", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V1);

    const fromEnv = createNativePassengerBootstrap(
      readNativePassengerBootstrapConfig(),
    );
    expect(fromEnv.mode).toBe("configured");
    expect(fromEnv.runtime.options.policy?.termsVersion).toBe(TERMS_V1);
    expect(fromEnv.runtime.options.policy?.privacyVersion).toBe(PRIVACY_V1);

    await fromEnv.runtime.options.policy?.onOpen("terms");
    await fromEnv.runtime.options.policy?.onOpen("privacy");
    expect(external.openURL.mock.calls).toEqual([[TERMS_URL], [PRIVACY_URL]]);

    // Also resolves from expoConfig.extra.passengerLegalPolicy when runtime process.env lacks NEXT_PUBLIC_*
    external.openURL.mockClear();
    external.expoConfig = {
      extra: {
        passengerLegalPolicy: {
          configured: true,
          termsUrl: `${TERMS_URL}/extra`,
          privacyUrl: `${PRIVACY_URL}/extra`,
          termsVersion: TERMS_V2,
          privacyVersion: PRIVACY_V2,
        },
      },
    };
    const fromExtra = createNativePassengerBootstrap({
      mode: "configured",
      baseUrl: BASE,
      callbackUri: CALLBACK,
    });
    expect(fromExtra.runtime.options.policy?.termsVersion).toBe(TERMS_V2);
    expect(fromExtra.runtime.options.policy?.privacyVersion).toBe(PRIVACY_V2);
    await fromExtra.runtime.options.policy?.onOpen("terms");
    await fromExtra.runtime.options.policy?.onOpen("privacy");
    expect(external.openURL.mock.calls).toEqual([
      [`${TERMS_URL}/extra`],
      [`${PRIVACY_URL}/extra`],
    ]);
  });

  it("shows an explicit missing-config alert in configured mode instead of silently skipping policy", async () => {
    configuredBaseEnv();
    const server = createServerBoundary(makeAccount());
    vi.stubGlobal("fetch", server.fetchImpl);

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-config-missing")).toBe(true);
    expect(textOf(tree, "passenger-policy-config-missing")).toContain("條款");
    expect(present(tree, "passenger-policy-consent-gate")).toBe(false);
  });

  it("requires explicit consent on first login, opens legal URLs, persists via PATCH /me, and unlocks the app", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V1);
    external.stored = JSON.stringify({
      accessToken: "token-first-login",
      refreshToken: "refresh-first-login",
    });
    const server = createServerBoundary(makeAccount());
    vi.stubGlobal("fetch", server.fetchImpl);

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-config-missing")).toBe(false);
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    expect(textOf(tree, "policy-gate-title")).toContain("首次登入");
    expect(
      tree.root.findByProps({ testID: "policy-gate-submit" }).props.disabled,
    ).toBe(true);

    await press(tree, "policy-gate-open-terms");
    await press(tree, "policy-gate-open-privacy");
    expect(external.openURL.mock.calls).toEqual([[TERMS_URL], [PRIVACY_URL]]);

    await toggle(tree, "policy-gate-consent", true);
    expect(
      tree.root.findByProps({ testID: "policy-gate-submit" }).props.disabled,
    ).toBe(false);

    await press(tree, "policy-gate-submit");
    expect(server.patches).toEqual([
      { termsVersion: TERMS_V1, privacyVersion: PRIVACY_V1 },
    ]);
    expect(present(tree, "passenger-policy-consent-gate")).toBe(false);
  });

  it("re-prompts consent when configured policy version updates and skips gate when already matching", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V2, PRIVACY_V2);
    external.stored = JSON.stringify({
      accessToken: "token-version-update",
      refreshToken: "refresh-version-update",
    });
    const server = createServerBoundary(
      makeAccount({ termsVersion: TERMS_V1, privacyVersion: PRIVACY_V1 }),
    );
    vi.stubGlobal("fetch", server.fetchImpl);

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    expect(textOf(tree, "policy-gate-title")).toContain("已更新");

    await toggle(tree, "policy-gate-consent", true);
    await press(tree, "policy-gate-submit");
    expect(server.patches).toEqual([
      { termsVersion: TERMS_V2, privacyVersion: PRIVACY_V2 },
    ]);
    expect(present(tree, "passenger-policy-consent-gate")).toBe(false);

    // Remounting with an account already at TERMS_V2 / PRIVACY_V2 does not block
    const treeMatching = await mountBootstrap();
    expect(present(treeMatching, "passenger-policy-consent-gate")).toBe(false);
    expect(present(treeMatching, "native-passenger-application")).toBe(true);
  });

  it("stays blocked with an error when PATCH /me fails or does not persist versions, and allows refusal logout", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V1);
    external.stored = JSON.stringify({
      accessToken: "token-fail",
      refreshToken: "refresh-fail",
    });
    const server = createServerBoundary(makeAccount(), { failPatch: true });
    vi.stubGlobal("fetch", server.fetchImpl);

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    await toggle(tree, "policy-gate-consent", true);
    await press(tree, "policy-gate-submit");

    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    expect(present(tree, "policy-gate-error")).toBe(true);

    // Refusing consent logs out and returns to login screen
    await press(tree, "policy-gate-refuse");
    expect(present(tree, "passenger-policy-consent-gate")).toBe(false);
    expect(present(tree, "app-login")).toBe(true);
    expect(external.stored).toBeNull();
  });

  it("stays blocked when server returns 200 without persisting both versions, requires consent on partial privacy mismatch, and handles Linking failure", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V2);
    external.stored = JSON.stringify({
      accessToken: "token-partial",
      refreshToken: "refresh-partial",
    });
    // Account has current termsVersion but outdated privacyVersion
    const server = createServerBoundary(
      makeAccount({ termsVersion: TERMS_V1, privacyVersion: PRIVACY_V1 }),
      { omitPersistedVersion: true },
    );
    vi.stubGlobal("fetch", server.fetchImpl);

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    expect(textOf(tree, "policy-gate-title")).toContain("已更新");

    external.openURL.mockRejectedValueOnce(new Error("cannot_open_url"));
    await press(tree, "policy-gate-open-privacy");
    expect(present(tree, "policy-gate-error")).toBe(true);
    expect(textOf(tree, "policy-gate-error")).toContain("無法開啟條款連結");

    await toggle(tree, "policy-gate-consent", true);
    await press(tree, "policy-gate-submit");
    expect(server.patches).toEqual([
      { termsVersion: TERMS_V1, privacyVersion: PRIVACY_V2 },
    ]);
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    expect(textOf(tree, "policy-gate-error")).toContain("尚未記錄");
  });

  it("still transitions to signed_out when refuseConsent finishes logout after the consent overlay unmounts", async () => {
    configuredBaseEnv();
    stubWebPolicyEnv(TERMS_V1, PRIVACY_V1);
    external.stored = JSON.stringify({
      accessToken: "token-unmount-refuse",
      refreshToken: "refresh-unmount-refuse",
    });
    let releaseLogout!: () => void;
    const logoutStarted = new Promise<void>((resolve) => {
      const server = createServerBoundary(makeAccount());
      const baseFetch = server.fetchImpl;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === "/api/passenger-app/auth/logout") {
            resolve();
            await new Promise<void>((done) => {
              releaseLogout = done;
            });
          }
          return baseFetch(input, init);
        }),
      );
    });

    const tree = await mountBootstrap();
    expect(present(tree, "passenger-policy-consent-gate")).toBe(true);
    let refusePromise!: Promise<void>;
    await act(async () => {
      refusePromise = tree.root
        .findByProps({ testID: "policy-gate-refuse" })
        .props.onPress();
      await logoutStarted;
    });
    await act(async () => {
      tree.unmount();
      releaseLogout();
      await refusePromise;
      await flush();
    });
    const index = mounted.indexOf(tree);
    if (index >= 0) mounted.splice(index, 1);
    expect(external.stored).toBeNull();
  });
});

describe("PAX-NATIVE-TERMS-CONSENT-WIRING-20261209: PassengerAccountScreen policy states", () => {
  it("shows explicit unavailable alert in configured mode when policy is missing instead of silently omitting", async () => {
    const fixture = createAccountScreenFixture(makeAccount());
    const tree = await mountAccountScreen(fixture, { mode: "configured" });

    expect(present(tree, "account-policy-unavailable")).toBe(true);
    expect(textOf(tree, "account-policy-unavailable")).toContain("尚未設定");
    expect(present(tree, "account-save-policy")).toBe(false);

    // Demo mode without policy does not show configured missing-policy alert
    const demoTree = await mountAccountScreen(fixture, { mode: "demo" });
    expect(present(demoTree, "account-policy-unavailable")).toBe(false);
  });

  it("surfaces version update in PassengerAccountScreen and updates via PATCH /me, then shows agreed state", async () => {
    const fixture = createAccountScreenFixture(
      makeAccount({ termsVersion: TERMS_V1, privacyVersion: PRIVACY_V1 }),
    );
    const onOpen = vi.fn(async () => {
      throw new Error("link_open_failed");
    });
    const tree = await mountAccountScreen(fixture, {
      policy: {
        termsVersion: TERMS_V2,
        privacyVersion: PRIVACY_V2,
        onOpen,
      },
    });

    expect(present(tree, "account-policy-status")).toBe(true);
    expect(textOf(tree, "account-policy-status")).toContain("已更新");
    expect(present(tree, "account-save-policy")).toBe(true);

    await press(tree, "account-open-terms");
    expect(textOf(tree, "account-error")).toContain("無法開啟條款連結");

    await toggle(tree, "account-policy-consent", true);
    await press(tree, "account-save-policy");

    expect(fixture.patches).toEqual([
      { termsVersion: TERMS_V2, privacyVersion: PRIVACY_V2 },
    ]);
    expect(textOf(tree, "account-policy-status")).toContain("已同意目前版本");
    expect(present(tree, "account-save-policy")).toBe(false);
    expect(present(tree, "account-open-terms")).toBe(true);
    expect(present(tree, "account-open-privacy")).toBe(true);
  });
});
