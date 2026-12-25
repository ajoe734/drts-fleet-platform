import React from "react";
import { act, create } from "react-test-renderer";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import * as ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SIM boundaries only: real +native-intent, Expo Router linking, Expo WebBrowser,
// NativePassengerBootstrap, NativePassengerRuntime, NativePassengerApplication,
// NativePaymentMethodsScreen and @drts/passenger-client execute unchanged.
// No device, server, or real payment transaction is executed.
const external = vi.hoisted(() => ({
  urls: new Set<(event: { url: string }) => unknown>(),
  appStates: new Set<(state: string) => void>(),
  // How the App's screen was first opened, and the last link the App received.
  // Android keeps the two apart; see "An App that Android ended" below.
  initialURL: null as string | null,
  linkingURL: null as string | null,
  stored: new Map<string, string>(),
  writes: [] as Array<{ accessToken: string; refreshToken: string }>,
  events: [] as string[],
  injections: [] as string[],
  browserCalls: [] as string[],
  browserResults: [] as unknown[],
  sdkBrowser: null as
    | null
    | ((url: string, callback: string) => Promise<unknown>),
  sequence: 0,
  onSecureStoreGet: null as
    | null
    | ((key: string, fallback: () => string | null) => Promise<string | null>),
  onSecureStoreSet: null as
    | null
    | ((key: string, value: string, fallback: () => void) => Promise<void>),
  onSecureStoreDelete: null as
    | null
    | ((key: string, fallback: () => void) => Promise<void>),
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "SafeAreaView",
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android", Version: 34 },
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
    addEventListener(type: string, listener: (state: string) => void) {
      if (type !== "change")
        throw new Error(`unexpected_appstate_event:${type}`);
      external.appStates.add(listener);
      return { remove: () => external.appStates.delete(listener) };
    },
  },
}));
vi.mock("expo-router", () => ({ Stack: "ExpoStack" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("react-native-maps", () => ({
  default: "NativeMapView",
  Marker: "NativeMapMarker",
  Polyline: "NativeMapPolyline",
  PROVIDER_GOOGLE: "google",
}));
vi.mock("react-native-webview", async () => {
  const react = await import("react");
  return {
    WebView: react.forwardRef<unknown, Record<string, unknown>>(
      function MockNativePaymentWebView(props, ref) {
        react.useImperativeHandle(ref, () => ({
          injectJavaScript(script: string) {
            external.injections.push(script);
          },
        }));
        return react.createElement("MockNativePaymentWebView", props);
      },
    ),
  };
});
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => {
    const fallback = () => external.stored.get(key) ?? null;
    if (external.onSecureStoreGet) {
      return external.onSecureStoreGet(key, fallback);
    }
    return fallback();
  },
  setItemAsync: async (key: string, value: string) => {
    const apply = () => {
      const parsed = JSON.parse(value) as {
        accessToken?: string;
        refreshToken?: string;
      };
      if (
        typeof parsed.accessToken === "string" &&
        typeof parsed.refreshToken === "string"
      ) {
        external.writes.push({
          accessToken: parsed.accessToken,
          refreshToken: parsed.refreshToken,
        });
        external.events.push(`persist:${key}:${parsed.accessToken}`);
      } else {
        external.events.push(`persist:${key}`);
      }
      external.stored.set(key, value);
    };
    if (external.onSecureStoreSet) {
      await external.onSecureStoreSet(key, value, apply);
      return;
    }
    apply();
  },
  deleteItemAsync: async (key: string) => {
    const apply = () => {
      external.events.push(`clear:${key}`);
      external.stored.delete(key);
    };
    if (external.onSecureStoreDelete) {
      await external.onSecureStoreDelete(key, apply);
      return;
    }
    apply();
  },
}));
vi.mock("expo-web-browser", () => ({
  async openAuthSessionAsync(url: string, callback: string) {
    if (!external.sdkBrowser) throw new Error("actual_sdk_not_loaded");
    const result = await external.sdkBrowser(url, callback);
    external.browserResults.push(result);
    return result;
  },
}));
vi.mock("expo-linking", () => ({
  openURL: vi.fn(async () => {}),
  getInitialURL: async () => external.initialURL,
  getLinkingURL: () => external.linkingURL,
}));
vi.mock("expo-modules-core", () => ({
  uuid: { v4: () => `cold-payment-req-${++external.sequence}` },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: { uri: "file:///cold-payment-cache" } },
  File: vi.fn(),
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: vi.fn(async () => false),
  shareAsync: vi.fn(async () => {}),
}));

import PassengerAppEntry from "../../../app/index";
import PassengerRootLayout from "../../../app/_layout";
import {
  NATIVE_PASSENGER_PAYMENT_RETURN_URI,
  redirectSystemPath,
} from "../../../app/+native-intent";
import { NativePassengerRuntime } from "../../../lib/native-passenger-runtime";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const APP = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const BASE = "https://native-payment-cold-return.example.invalid";
const CALLBACK = "drtspassenger://auth/callback";
const PAYMENT_RETURN = NATIVE_PASSENGER_PAYMENT_RETURN_URI;
const SESSION_KEY = "drts.passenger.session.v1";
const PENDING_BIND_KEY = "drts.passenger.payment.pending.v1";
const PENDING_BIND_AUTO_KEY = `${PENDING_BIND_KEY}.auto`;
const PAYMENT_3DS_URL = "https://cc-stage.ecpay.com.tw/ThreeD/ColdReturnVerify";
const METHODS = "/api/passenger-app/payment-methods";
const SESSION = `${METHODS}?binding_session=1`;
const CHANNEL = "drts-native-ecpay-fields";

const PAIR_A = {
  accessToken: "sim-cold-access-A",
  refreshToken: "sim-cold-refresh-A",
};
const PAIR_A2 = {
  accessToken: "sim-cold-access-A2",
  refreshToken: "sim-cold-refresh-A2",
};
const PAIR_B = {
  accessToken: "sim-cold-access-B",
  refreshToken: "sim-cold-refresh-B",
};

const ACCOUNT_A = {
  drtsPassengerId: "sim-cold-passenger-A",
  displayName: "冷啟動測試乘客 A",
  contactPhone: "+886900000001",
  contactPhoneVerified: true,
  feeAcknowledgementVersion: "sim-cold-fee",
  status: "active" as const,
  createdAt: "2026-11-23T00:00:00Z",
};

const ACCOUNT_B = {
  drtsPassengerId: "sim-cold-passenger-B",
  displayName: "冷啟動測試乘客 B",
  contactPhone: "+886900000002",
  contactPhoneVerified: true,
  feeAcknowledgementVersion: "sim-cold-fee",
  status: "active" as const,
  createdAt: "2026-11-23T00:00:00Z",
};

function method(id: string, last4 = "4242") {
  return {
    payment_method_id: id,
    last4,
    card_type: "VISA",
    expiry_month: "12",
    expiry_year: "2099",
    is_default: true,
  };
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface HttpCall {
  url: string;
  path: string;
  method: string;
  authorization: string | null;
  body: string | undefined;
}

function httpBoundary() {
  const state = {
    methodsA: [] as Array<ReturnType<typeof method>>,
    methodsB: [] as Array<ReturnType<typeof method>>,
    rejectAccessAOnce: false,
    revokeA: false,
    merchantSequence: 0,
    unexpected: [] as string[],
    onBindPost: null as
      | null
      | ((
          call: HttpCall,
          owner: "A" | "B",
        ) => Promise<Response> | Response | undefined),
  };
  const calls: HttpCall[] = [];

  function resolveOwner(authorization: string | null): "A" | "B" | null {
    if (authorization === `Bearer ${PAIR_A.accessToken}`) {
      if (state.revokeA) return null;
      if (state.rejectAccessAOnce) {
        state.rejectAccessAOnce = false;
        return null;
      }
      return "A";
    }
    if (authorization === `Bearer ${PAIR_A2.accessToken}`) {
      return state.revokeA ? null : "A";
    }
    if (authorization === `Bearer ${PAIR_B.accessToken}`) return "B";
    return null;
  }

  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const parsed = new URL(url);
    const reqPath = `${parsed.pathname}${parsed.search}`;
    const call: HttpCall = {
      url,
      path: reqPath,
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("Authorization"),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    external.events.push(
      `http:${call.method}:${reqPath}:${call.authorization ?? "none"}`,
    );

    if (!url.startsWith(`${BASE}/`)) {
      state.unexpected.push(`${call.method} ${url}`);
      throw new Error(`Unexpected HTTP boundary: ${call.method} ${url}`);
    }

    if (call.method === "GET") {
      if (reqPath === "/api/passenger-app/auth/providers") {
        return jsonResponse({ data: { providers: ["google"] } });
      }
      if (reqPath === "/api/passenger-app/me/identities") {
        return jsonResponse({ data: { identities: [] } });
      }
      if (reqPath === "/api/passenger-app/me") {
        const owner = resolveOwner(call.authorization);
        if (!owner) {
          return jsonResponse({ error: { code: "unauthorized" } }, 401);
        }
        return jsonResponse({
          data: { account: owner === "A" ? ACCOUNT_A : ACCOUNT_B },
        });
      }
      if (reqPath === "/api/passenger-app/fares") {
        return jsonResponse({
          data: {
            currentVersion: {
              version: "sim-cold-fee",
              effectiveAt: "2023-04-01T00:00:00Z",
              baseFare: 85,
              baseDistanceMeters: 1250,
              distanceRate: 5,
              distanceIncrementMeters: 200,
              delayRate: 5,
              delayIncrementSeconds: 60,
              nightSurcharge: 20,
              nightSurchargeWindowStart: "23:00",
              nightSurchargeWindowEnd: "06:00",
              additionalFees: {},
            },
          },
        });
      }
      if (reqPath === "/api/passenger-app/settings") {
        return jsonResponse({
          data: { minLeadTimeMinutes: 30, requireSmsVerification: false },
        });
      }
      if (reqPath === METHODS) {
        const owner = resolveOwner(call.authorization);
        if (!owner) {
          return jsonResponse({ error: { code: "unauthorized" } }, 401);
        }
        return jsonResponse({
          data: { methods: owner === "A" ? state.methodsA : state.methodsB },
        });
      }
      if (reqPath === SESSION) {
        const owner = resolveOwner(call.authorization);
        if (!owner) {
          return jsonResponse({ error: { code: "unauthorized" } }, 401);
        }
        return jsonResponse({
          data: {
            provider: "ecpay",
            merchant_token: `sim-cold-merchant-${++state.merchantSequence}`,
            token_expire_date: "2099/12/31 23:59:59",
            sandbox: true,
            server_type: "Stage",
            sdk_script_url:
              "https://ecpg-stage.ecpay.com.tw/Scripts/sdk-1.0.0.js",
            approved_action_origins: [
              "https://ecpg-stage.ecpay.com.tw",
              "https://payment-stage.ecpay.com.tw",
              "https://cc-stage.ecpay.com.tw",
            ],
          },
        });
      }
    }

    if (call.method === "POST") {
      if (reqPath === METHODS) {
        const owner = resolveOwner(call.authorization);
        if (!owner) {
          return jsonResponse({ error: { code: "unauthorized" } }, 401);
        }
        if (state.onBindPost) {
          const custom = await state.onBindPost(call, owner);
          if (custom) return custom;
        }
        return jsonResponse({
          data: {
            status: "action_required",
            next_action_url: PAYMENT_3DS_URL,
          },
        });
      }
      if (reqPath === "/api/passenger-app/auth/refresh") {
        const parsedBody = JSON.parse(call.body ?? "{}") as {
          refreshToken?: string;
        };
        if (parsedBody.refreshToken === PAIR_A.refreshToken && !state.revokeA) {
          return jsonResponse({ data: PAIR_A2 });
        }
        if (parsedBody.refreshToken === PAIR_B.refreshToken) {
          return jsonResponse({ data: PAIR_B });
        }
        return jsonResponse({ error: { code: "invalid_grant" } }, 401);
      }
      if (reqPath === "/api/passenger-app/auth/logout") {
        return jsonResponse({ data: { success: true } });
      }
    }

    state.unexpected.push(`${call.method} ${url}`);
    throw new Error(`Unexpected HTTP boundary: ${call.method} ${url}`);
  });

  return {
    state,
    calls,
    fetch,
    meGets: () =>
      calls.filter(
        (c) => c.path === "/api/passenger-app/me" && c.method === "GET",
      ),
    methodGets: () =>
      calls.filter((c) => c.path === METHODS && c.method === "GET"),
    binds: () => calls.filter((c) => c.path === METHODS && c.method === "POST"),
    refreshes: () =>
      calls.filter(
        (c) =>
          c.path === "/api/passenger-app/auth/refresh" && c.method === "POST",
      ),
  };
}

interface TestNode {
  type: unknown;
  props: Record<string, unknown>;
  findByProps(props: Record<string, unknown>): TestNode;
  findAllByProps(props: Record<string, unknown>): TestNode[];
  findAll(predicate: (node: TestNode) => boolean): TestNode[];
}
interface Renderer {
  root: TestNode;
  unmount(): void;
}
type PaymentWebViewInstance = TestNode & {
  props: {
    testID: string;
    source: { html: string };
    onMessage(event: { nativeEvent: { data: string } }): void;
  };
};
interface NavigationState {
  routes: Array<{ name: string; state?: NavigationState }>;
}
interface LinkingOptions {
  config: { screens: Record<string, unknown> };
  getInitialURL(): string | null | Promise<string | null>;
  subscribe(listener: (url: string) => void): () => void;
  getStateFromPath(value: string, config: unknown): NavigationState | undefined;
  getActionFromState(state: NavigationState, config: unknown): unknown;
}
interface Navigation {
  getRootState(): { routeNames: string[] };
  dispatch(action: unknown): void;
  resetRoot(state: NavigationState): void;
}
interface ProcessSdk {
  linking: LinkingOptions;
  useLinking(
    ref: { current: Navigation },
    options: LinkingOptions,
    onUnhandled: (path: unknown) => void,
  ): { getInitialState(): Promise<NavigationState | undefined> };
  extractPath(prefixes: string[], url: string): string;
  loaded: Set<string>;
}
type CjsModule = { exports: unknown };
type CjsWrapper = (
  module: CjsModule,
  exports: unknown,
  require: (specifier: string) => unknown,
  filename: string,
  dirname: string,
) => void;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null)
    throw new Error("expected_sdk_module_exports");
  return value as Record<string, unknown>;
}

/**
 * Instantiates a fresh Expo Router + WebBrowser module graph for one OS process
 * lifetime so `getLinkingConfig`'s `hasCachedInitialUrl` and URL listeners
 * reset across simulated OS process kills.
 */
function createProcessSdk(): ProcessSdk {
  const appRequire = createRequire(path.join(APP, "package.json"));
  const routerPackage = appRequire.resolve("expo-router/package.json");
  const routerRoot = path.dirname(routerPackage);
  const browserRoot = path.dirname(
    appRequire.resolve("expo-web-browser/package.json"),
  );
  const nativePackage = createRequire(routerPackage).resolve(
    "@react-navigation/native/package.json",
  );
  const coreRoot = path.dirname(
    createRequire(nativePackage).resolve("@react-navigation/core/package.json"),
  );
  const modules = new Map<string, CjsModule>();
  const loaded = new Set<string>();
  const nativeExports: Record<string, unknown> = {};
  const linking = {
    addEventListener(
      type: string,
      listener: (event: { url: string }) => unknown,
    ) {
      if (type !== "url") throw new Error(`unexpected_linking_event:${type}`);
      external.urls.add(listener);
      return { remove: () => external.urls.delete(listener) };
    },
    getInitialURL: async () => external.initialURL,
    getLinkingURL: () => external.linkingURL,
    createURL: (route: string) => `drtspassenger://${route}`,
    openURL: async () => {},
  };
  const appState = {
    currentState: "active",
    addEventListener(type: string, listener: (state: string) => void) {
      if (type !== "change")
        throw new Error(`unexpected_appstate_event:${type}`);
      external.appStates.add(listener);
      return { remove: () => external.appStates.delete(listener) };
    },
  };
  const nativeBrowser = {
    async openBrowserAsync(url: string) {
      external.browserCalls.push(url);
      return { type: "opened" };
    },
  };
  const rn = {
    Platform: { OS: "android" },
    Linking: linking,
    AppState: appState,
    processColor: (color: unknown) => color,
  };
  const expoCore = {
    Platform: rn.Platform,
    UnavailabilityError: class extends Error {},
    requireNativeModule(name: string) {
      if (name !== "ExpoWebBrowser")
        throw new Error(`unexpected_native:${name}`);
      return nativeBrowser;
    },
  };

  function load(filename: string): unknown {
    const cached = modules.get(filename);
    if (cached) return cached.exports;
    const module: CjsModule = { exports: {} };
    modules.set(filename, module);
    loaded.add(filename);
    if (filename.endsWith(".json")) {
      module.exports = JSON.parse(readFileSync(filename, "utf8")) as unknown;
      return module.exports;
    }
    const nativeRequire = createRequire(filename);
    function localRequire(specifier: string): unknown {
      if (specifier === "react") return React;
      if (specifier === "react-native") return rn;
      if (specifier === "expo-linking") return linking;
      if (specifier === "expo-modules-core") return expoCore;
      if (specifier === "@react-navigation/native") return nativeExports;
      if (!specifier.startsWith(".")) return nativeRequire(specifier);
      const base = path.resolve(path.dirname(filename), specifier);
      const choices = [
        base,
        `${base}.android.js`,
        `${base}.native.js`,
        `${base}.js`,
        `${base}.ts`,
      ];
      const found = choices.find((candidate) => existsSync(candidate));
      if (!found) return load(nativeRequire.resolve(specifier));
      return load(found);
    }
    const result = ts.transpileModule(readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
        allowJs: true,
      },
    });
    const run = new Script(
      `(function(module,exports,require,__filename,__dirname){\n${result.outputText}\n})`,
      { filename },
    ).runInThisContext() as CjsWrapper;
    run(module, module.exports, localRequire, filename, path.dirname(filename));
    return module.exports;
  }

  for (const name of [
    "getActionFromState",
    "validatePathConfig",
    "useNavigationIndependentTree",
  ]) {
    Object.assign(
      nativeExports,
      record(load(path.join(coreRoot, "lib/module", `${name}.js`))),
    );
  }
  const webBrowser = record(load(path.join(browserRoot, "src/WebBrowser.ts")));
  external.sdkBrowser = webBrowser.openAuthSessionAsync as NonNullable<
    typeof external.sdkBrowser
  >;
  const routeFiles = readdirSync(path.join(APP, "app")).filter((name) =>
    /\.[tj]sx?$/.test(name),
  );
  const context = Object.assign(
    (key: string) => {
      if (key === "./index.tsx") return { default: PassengerAppEntry };
      if (key === "./_layout.tsx") return { default: PassengerRootLayout };
      return load(path.join(APP, "app", key.slice(2)));
    },
    { keys: () => routeFiles.map((name) => `./${name}`) },
  );
  const getRoutes = record(load(path.join(routerRoot, "build/getRoutes.js")))
    .getRoutes as (context: unknown, options: unknown) => unknown;
  const routes = getRoutes(context, {
    platform: "android",
    importMode: "sync",
    ignoreEntryPoints: true,
  });
  const getLinkingConfig = record(
    load(path.join(routerRoot, "build/getLinkingConfig.js")),
  ).getLinkingConfig as (...args: unknown[]) => LinkingOptions;
  const options = getLinkingConfig(routes, context, () => ({ segments: [] }), {
    metaOnly: true,
  });
  const useLinking = record(
    load(path.join(routerRoot, "build/fork/useLinking.native.js")),
  ).useLinking as ProcessSdk["useLinking"];
  const extractPath = record(
    load(path.join(routerRoot, "build/fork/extractPathFromURL.js")),
  ).extractExpoPathFromURL as ProcessSdk["extractPath"];
  return { linking: options, useLinking, extractPath, loaded };
}

const mounted: Renderer[] = [];

async function flush() {
  for (let i = 0; i < 80; ++i) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function present(tree: Renderer, id: string) {
  return tree.root.findAllByProps({ testID: id }).length > 0;
}

async function press(tree: Renderer, id: string) {
  await act(async () => {
    await (
      tree.root.findByProps({ testID: id }).props as {
        onPress(): void | Promise<void>;
      }
    ).onPress();
    await flush();
  });
}

function webview(tree: Renderer) {
  const nodes = tree.root.findAll(
    (node) => node.type === "MockNativePaymentWebView",
  );
  expect(
    nodes,
    "configured payment add must mount the hosted WebView renderer",
  ).toHaveLength(1);
  return nodes[0]! as PaymentWebViewInstance;
}

async function sendWebView(
  node: PaymentWebViewInstance,
  message: Record<string, unknown>,
) {
  await act(async () => {
    node.props.onMessage({
      nativeEvent: { data: JSON.stringify({ channel: CHANNEL, ...message }) },
    });
    await flush();
  });
}

async function collectAndSubmitBind(
  tree: Renderer,
  providerToken: string,
): Promise<{ pending: Promise<void> }> {
  await press(tree, "app-nav-account");
  await press(tree, "app-nav-payment");
  await press(tree, "payment-add");
  const view = webview(tree);
  await sendWebView(view, { type: "ready" });
  const beforeInject = external.injections.length;
  let collectPending!: Promise<void>;
  await act(async () => {
    collectPending = (
      tree.root.findByProps({ testID: "payment-bind" }).props as {
        onPress(): Promise<void>;
      }
    ).onPress();
    await flush();
  });
  expect(external.injections).toHaveLength(beforeInject + 1);
  const captured = /collect\((["'])([^"']+)\1\)/.exec(
    external.injections[beforeInject]!,
  );
  expect(captured).not.toBeNull();
  await act(async () => {
    view.props.onMessage({
      nativeEvent: {
        data: JSON.stringify({
          channel: CHANNEL,
          type: "credential",
          requestId: captured![2]!,
          providerToken,
        }),
      },
    });
    await flush();
  });
  return { pending: collectPending };
}

async function collectAndStartVerify(tree: Renderer, providerToken: string) {
  const { pending: collectPending } = await collectAndSubmitBind(
    tree,
    providerToken,
  );
  await act(async () => {
    await collectPending;
    await flush();
  });
  expect(present(tree, "payment-verify")).toBe(true);
  // Simulate launching the external 3DS browser while keeping the promise open
  // until the OS kills the app process.
  let verifyPending!: Promise<void>;
  await act(async () => {
    verifyPending = (
      tree.root.findByProps({ testID: "payment-verify" }).props as {
        onPress(): Promise<void>;
      }
    ).onPress();
    await flush();
  });
  expect(external.browserCalls.at(-1)).toBe(PAYMENT_3DS_URL);
  return { verifyPending };
}

function RouterObserver({
  sdk,
  actions,
}: {
  sdk: ProcessSdk;
  actions: unknown[];
}) {
  const navigation = React.useRef<Navigation>({
    getRootState: () => ({
      routeNames: Object.keys(sdk.linking.config.screens),
    }),
    dispatch: (action) => actions.push(action),
    resetRoot: (state) => actions.push({ type: "RESET", payload: state }),
  });
  sdk.useLinking(navigation, sdk.linking, () => {});
  return null;
}

/**
 * Simulates the OS terminating the Expo/React Native process while retaining
 * only SecureStore (`external.stored`).
 */
async function killProcess(tree: Renderer) {
  await act(async () => {
    for (const listener of [...external.appStates]) listener("background");
    tree.unmount();
    await flush();
  });
  const index = mounted.indexOf(tree);
  if (index !== -1) mounted.splice(index, 1);
  external.urls.clear();
  external.appStates.clear();
  external.initialURL = null;
  external.linkingURL = null;
  external.sdkBrowser = null;
}

/** A link for an App that is running: Android tells it, and remembers it. */
async function receiveLink(url: string) {
  external.linkingURL = url;
  await act(async () => {
    for (const listener of [...external.urls]) listener({ url });
    await flush();
  });
}

/**
 * Simulates a cold OS launch from `initialURL`: runs actual Expo Router
 * `getLinkingConfig().getInitialURL()` -> `redirectSystemPath({ path, initial: true })`,
 * resolves navigation state via `getStateFromPath`, and mounts `<PassengerAppEntry />`
 * (which owns `<NativePassengerBootstrap />`) when the initial path resolves to the app root.
 *
 * `lastUrl` is a link that Android handed to the App right after opening its old
 * screen. React Native drops it, so no `url` event follows.
 */
async function coldStartWithInitialUrl(
  initialUrl: string | null,
  f: ReturnType<typeof httpBoundary>,
  lastUrl = initialUrl,
) {
  vi.stubGlobal("fetch", f.fetch);
  external.initialURL = initialUrl;
  external.linkingURL = lastUrl;
  const sdk = createProcessSdk();
  const resolvedUrl = await sdk.linking.getInitialURL();
  const navState =
    typeof resolvedUrl === "string"
      ? sdk.linking.getStateFromPath(
          sdk.extractPath([], resolvedUrl),
          sdk.linking.config,
        )
      : undefined;
  const serializedState = JSON.stringify(navState ?? null);
  const isNotFound = serializedState.includes("+not-found");
  const actions: unknown[] = [];
  let tree: Renderer | null = null;
  if (!isNotFound) {
    await act(async () => {
      tree = create(
        <>
          <RouterObserver sdk={sdk} actions={actions} />
          <PassengerAppEntry />
        </>,
      ) as unknown as Renderer;
      await flush();
    });
    mounted.push(tree!);
  }
  return {
    sdk,
    resolvedUrl,
    navState,
    serializedState,
    isNotFound,
    actions,
    tree: tree as Renderer | null,
  };
}

beforeEach(() => {
  external.urls.clear();
  external.appStates.clear();
  external.initialURL = null;
  external.linkingURL = null;
  external.stored.clear();
  external.writes.length = 0;
  external.events.length = 0;
  external.injections.length = 0;
  external.browserCalls.length = 0;
  external.browserResults.length = 0;
  external.sdkBrowser = null;
  external.sequence = 0;
  external.onSecureStoreGet = null;
  external.onSecureStoreSet = null;
  external.onSecureStoreDelete = null;
  vi.stubGlobal("window", {});
  vi.stubGlobal("expo", undefined);
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "configured");
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_API_BASE_URL", BASE);
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI", CALLBACK);
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of mounted.splice(0)) renderer.unmount();
    await flush();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Cold-start payment 3DS return via real +native-intent, NativePassengerBootstrap, and authenticated owner readback", () => {
  it(
    "cold-starts via redirectSystemPath -> NativePassengerBootstrap, restores the same account, lands directly on Payment Methods, and reads back the materialized card",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const startSpy = vi.spyOn(NativePassengerRuntime.prototype, "start");
      const disposeSpy = vi.spyOn(NativePassengerRuntime.prototype, "dispose");

      // Process 1: Passenger A starts bind and launches 3DS browser, then OS kills app.
      const proc1 = await coldStartWithInitialUrl(null, f);
      expect(proc1.tree).not.toBeNull();
      expect(present(proc1.tree!, "native-passenger-application")).toBe(true);
      const { verifyPending: verifyInProc1 } = await collectAndStartVerify(
        proc1.tree!,
        "sim-cold-opaque-token-A",
      );
      let proc1VerifySettled = false;
      void verifyInProc1.then(
        () => {
          proc1VerifySettled = true;
        },
        () => {
          proc1VerifySettled = true;
        },
      );
      expect(f.binds()).toHaveLength(1);
      const rawPending = external.stored.get(PENDING_BIND_KEY);
      expect(rawPending).toBeDefined();
      expect(JSON.parse(rawPending!)).toEqual({
        kind: "payment_bind_pending",
        passengerId: ACCOUNT_A.drtsPassengerId,
        beforeIds: [],
      });
      expect(rawPending).not.toContain(PAYMENT_3DS_URL);
      expect(rawPending).not.toContain("sim-cold-opaque-token-A");
      expect(rawPending).not.toContain("sim-cold-merchant-");
      await killProcess(proc1.tree!);
      expect(proc1VerifySettled).toBe(false);
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      // Server completes 3DS binding while the app process is dead.
      f.state.methodsA = [method("pm_cold_card_A", "4242")];

      // Process 2: OS cold-launches app from the dedicated payment return link.
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(
        [...proc2.sdk.loaded].some((filename) =>
          filename.endsWith("/app/+native-intent.ts"),
        ),
      ).toBe(true);
      expect(proc2.resolvedUrl).toBe("/");
      expect(proc2.isNotFound).toBe(false);
      expect(proc2.serializedState).toContain('"index"');
      expect(proc2.tree).not.toBeNull();

      // Fresh NativePassengerRuntime instance created and started on cold start.
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(startSpy.mock.contexts[1]).not.toBe(startSpy.mock.contexts[0]);
      expect(present(proc2.tree!, "native-passenger-application")).toBe(true);
      expect(f.meGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A.accessToken}`,
      );

      // Direct landing on Payment Methods with authoritative same-account readback.
      expect(present(proc2.tree!, "payment-refresh")).toBe(true);
      expect(present(proc2.tree!, "payment-method-pm_cold_card_A")).toBe(true);
      expect(present(proc2.tree!, "payment-default-pm_cold_card_A")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(present(proc2.tree!, "payment-dismiss-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.methodGets().length).toBeGreaterThanOrEqual(1);
      expect(f.methodGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A.accessToken}`,
      );
      expect(f.binds()).toHaveLength(1);

      // Navigating back to Account and re-entering Payment Methods does not replay success.
      await press(proc2.tree!, "app-nav-account");
      expect(present(proc2.tree!, "app-nav-payment")).toBe(true);
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-method-pm_cold_card_A")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(f.binds()).toHaveLength(1);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "recovers same-account pending state after OS kill, allows manual refresh without duplicate POST, and supports manual dismissal after failed cold return",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      const startSpy = vi.spyOn(NativePassengerRuntime.prototype, "start");
      const disposeSpy = vi.spyOn(NativePassengerRuntime.prototype, "dispose");

      // Process 1: Passenger A runs formal card bind and launches 3DS browser.
      const proc1 = await coldStartWithInitialUrl(null, f);
      expect(proc1.tree).not.toBeNull();
      expect(present(proc1.tree!, "native-passenger-application")).toBe(true);
      const { verifyPending: verifyInProc1 } = await collectAndStartVerify(
        proc1.tree!,
        "sim-cold-opaque-token-pending-A",
      );
      let proc1VerifySettled = false;
      void verifyInProc1.then(
        () => {
          proc1VerifySettled = true;
        },
        () => {
          proc1VerifySettled = true;
        },
      );

      // Confirm active pending/outstanding state before OS kill while browser has not returned.
      expect(f.binds()).toHaveLength(1);
      expect(present(proc1.tree!, "payment-outstanding")).toBe(true);
      expect(present(proc1.tree!, "payment-pending")).toBe(true);
      expect(present(proc1.tree!, "payment-success")).toBe(false);
      expect(external.browserResults).toHaveLength(0);
      expect(proc1VerifySettled).toBe(false);

      // OS terminates the app process while retaining same-account SecureStore & minimal pending bind.
      await killProcess(proc1.tree!);
      expect(proc1VerifySettled).toBe(false);
      expect(external.browserResults).toHaveLength(0);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(external.stored.get(SESSION_KEY)!)).toEqual(PAIR_A);
      expect(JSON.parse(external.stored.get(PENDING_BIND_KEY)!)).toEqual({
        kind: "payment_bind_pending",
        passengerId: ACCOUNT_A.drtsPassengerId,
        beforeIds: [],
      });

      // Server still has no materialized card on cold return: lands directly on Payment Methods
      // with same-account pending recovery and duplicate-bind protection.
      expect(f.state.methodsA).toEqual([]);
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(proc2.resolvedUrl).toBe("/");
      expect(proc2.isNotFound).toBe(false);
      expect(proc2.serializedState).toContain('"index"');
      expect(proc2.tree).not.toBeNull();
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(startSpy.mock.contexts[1]).not.toBe(startSpy.mock.contexts[0]);
      expect(present(proc2.tree!, "native-passenger-application")).toBe(true);
      expect(f.meGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A.accessToken}`,
      );
      expect(f.methodGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A.accessToken}`,
      );
      expect(present(proc2.tree!, "payment-refresh")).toBe(true);
      expect(present(proc2.tree!, "payment-outstanding")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(present(proc2.tree!, "payment-dismiss-pending")).toBe(true);
      expect(present(proc2.tree!, "payment-verify")).toBe(false);
      expect(present(proc2.tree!, "payment-empty")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.binds()).toHaveLength(1);

      // Once backend materializes the card, manual refresh reads it back without duplicate POST.
      f.state.methodsA = [method("pm_cold_pending_settled_A", "5678")];
      const getsBeforeRefresh = f.methodGets().length;
      await press(proc2.tree!, "payment-refresh");
      expect(f.methodGets().length).toBe(getsBeforeRefresh + 1);
      expect(f.methodGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A.accessToken}`,
      );
      expect(
        present(proc2.tree!, "payment-method-pm_cold_pending_settled_A"),
      ).toBe(true);
      expect(
        present(proc2.tree!, "payment-default-pm_cold_pending_settled_A"),
      ).toBe(true);
      expect(present(proc2.tree!, "payment-empty")).toBe(false);
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(present(proc2.tree!, "payment-outstanding")).toBe(false);
      expect(present(proc2.tree!, "payment-success")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(1);

      // Failed/cancelled cold return: if passenger starts another bind, OS kills, and backend
      // remains unchanged on failed return, passenger can manually dismiss pending state.
      await collectAndStartVerify(
        proc2.tree!,
        "sim-cold-opaque-token-failed-A",
      );
      expect(f.binds()).toHaveLength(2);
      await killProcess(proc2.tree!);
      const proc3 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=failed`,
        f,
      );
      expect(present(proc3.tree!, "payment-pending")).toBe(true);
      expect(present(proc3.tree!, "payment-dismiss-pending")).toBe(true);
      expect(present(proc3.tree!, "payment-success")).toBe(false);
      expect(
        proc3.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      await press(proc3.tree!, "payment-dismiss-pending");
      expect(present(proc3.tree!, "payment-pending")).toBe(false);
      expect(present(proc3.tree!, "payment-outstanding")).toBe(false);
      expect(present(proc3.tree!, "payment-success")).toBe(false);
      expect(
        proc3.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(2);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "refreshes an expired access token on cold start before reading payment methods, never treats ?ecpay_3ds=completed|failed|unknown as binding proof, and preserves cold/warm URI isolation",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.rejectAccessAOnce = true;
      f.state.methodsA = [];

      const proc = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(proc.resolvedUrl).toBe("/");
      expect(proc.isNotFound).toBe(false);
      expect(proc.tree).not.toBeNull();

      // Refresh persisted PAIR_A2 before retrying /me and loading Payment Methods directly.
      expect(f.refreshes()).toHaveLength(1);
      expect(JSON.parse(f.refreshes()[0]!.body ?? "{}")).toEqual({
        refreshToken: PAIR_A.refreshToken,
      });
      expect(f.refreshes()[0]?.authorization).toBeNull();
      expect(JSON.parse(external.stored.get(SESSION_KEY)!)).toEqual(PAIR_A2);
      expect(external.writes).toContainEqual(PAIR_A2);
      const initialExpiredMeIndex = external.events.indexOf(
        `http:GET:/api/passenger-app/me:Bearer ${PAIR_A.accessToken}`,
      );
      const refreshEventIndex = external.events.indexOf(
        "http:POST:/api/passenger-app/auth/refresh:none",
      );
      const persistA2Index = external.events.indexOf(
        `persist:${SESSION_KEY}:${PAIR_A2.accessToken}`,
      );
      const firstA2MeIndex = external.events.indexOf(
        `http:GET:/api/passenger-app/me:Bearer ${PAIR_A2.accessToken}`,
      );
      const firstA2MethodsIndex = external.events.indexOf(
        `http:GET:${METHODS}:Bearer ${PAIR_A2.accessToken}`,
      );
      expect(initialExpiredMeIndex).toBeGreaterThanOrEqual(0);
      expect(refreshEventIndex).toBeGreaterThanOrEqual(0);
      expect(persistA2Index).toBeGreaterThanOrEqual(0);
      expect(firstA2MeIndex).toBeGreaterThanOrEqual(0);
      expect(firstA2MethodsIndex).toBeGreaterThanOrEqual(0);
      expect(initialExpiredMeIndex).toBeLessThan(refreshEventIndex);
      expect(refreshEventIndex).toBeLessThan(persistA2Index);
      expect(persistA2Index).toBeLessThan(firstA2MeIndex);
      expect(persistA2Index).toBeLessThan(firstA2MethodsIndex);
      expect(firstA2MeIndex).toBeLessThan(firstA2MethodsIndex);

      // Direct landing on Payment Methods while server still has no card (no-bind query-param baseline):
      // ?ecpay_3ds=completed alone must NOT show payment-success or payment-pending.
      expect(f.methodGets().length).toBeGreaterThanOrEqual(1);
      expect(f.methodGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A2.accessToken}`,
      );
      expect(
        f
          .methodGets()
          .every(
            (call) => call.authorization === `Bearer ${PAIR_A2.accessToken}`,
          ),
      ).toBe(true);
      expect(present(proc.tree!, "payment-refresh")).toBe(true);
      expect(present(proc.tree!, "payment-empty")).toBe(true);
      expect(present(proc.tree!, "payment-success")).toBe(false);
      expect(present(proc.tree!, "payment-pending")).toBe(false);

      // Once backend settles, manual refresh reads with refreshed PAIR_A2.
      f.state.methodsA = [method("pm_cold_delayed_A", "5678")];
      await press(proc.tree!, "payment-refresh");
      expect(f.methodGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_A2.accessToken}`,
      );
      expect(present(proc.tree!, "payment-method-pm_cold_delayed_A")).toBe(
        true,
      );
      expect(f.binds()).toHaveLength(0);

      // Failed and unknown query params also land directly on Payment Methods without
      // treating URL params as payment success when server list is empty.
      await killProcess(proc.tree!);
      f.state.methodsA = [];
      for (const status of ["failed", "unknown"] as const) {
        const nextProc = await coldStartWithInitialUrl(
          `${PAYMENT_RETURN}?ecpay_3ds=${status}`,
          f,
        );
        expect(nextProc.resolvedUrl).toBe("/");
        expect(nextProc.isNotFound).toBe(false);
        expect(present(nextProc.tree!, "payment-refresh")).toBe(true);
        expect(present(nextProc.tree!, "payment-empty")).toBe(true);
        expect(present(nextProc.tree!, "payment-success")).toBe(false);
        expect(present(nextProc.tree!, "payment-pending")).toBe(false);
        await killProcess(nextProc.tree!);
      }

      // The configured login callback is not a page either: a cold start from
      // it opens home, and the code/state in the link is never used.
      {
        const sdk = createProcessSdk();
        const loginLink = `${CALLBACK}?code=cold-code&state=cold-state`;
        external.initialURL = loginLink;
        const resolved = await sdk.linking.getInitialURL();
        expect(resolved).toBe("/");
        const state = sdk.linking.getStateFromPath(
          sdk.extractPath([], String(resolved)),
          sdk.linking.config,
        );
        expect(JSON.stringify(state)).not.toContain("+not-found");
      }

      // Unrelated cold URLs stay untouched (resolve to +not-found) and warm
      // payment return continues to return "" while demo mode passes through.
      for (const unrelated of [
        `${PAYMENT_RETURN}-other?ecpay_3ds=completed`,
        `${CALLBACK}-other?code=cold-code&state=cold-state`,
      ]) {
        const sdk = createProcessSdk();
        external.initialURL = unrelated;
        const resolved = await sdk.linking.getInitialURL();
        expect(resolved).toBe(unrelated);
        const state = sdk.linking.getStateFromPath(
          sdk.extractPath([], String(resolved)),
          sdk.linking.config,
        );
        expect(JSON.stringify(state)).toContain("+not-found");
      }

      expect(
        redirectSystemPath({
          path: `${PAYMENT_RETURN}?ecpay_3ds=completed`,
          initial: false,
        }),
      ).toBe("");
      vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "demo");
      expect(
        redirectSystemPath({
          path: `${PAYMENT_RETURN}?ecpay_3ds=completed`,
          initial: true,
        }),
      ).toBe(`${PAYMENT_RETURN}?ecpay_3ds=completed`);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "lands on login without reading payment methods or retaining pending state when cold-started unauthenticated or with a revoked session",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      f.state.methodsA = [method("pm_must_not_leak_unauth", "4242")];

      // Case A: Empty SecureStore on cold payment return.
      const unauthProc = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(unauthProc.resolvedUrl).toBe("/");
      expect(unauthProc.isNotFound).toBe(false);
      expect(unauthProc.tree).not.toBeNull();
      expect(present(unauthProc.tree!, "app-login")).toBe(true);
      expect(present(unauthProc.tree!, "native-passenger-application")).toBe(
        false,
      );
      expect(present(unauthProc.tree!, "payment-success")).toBe(false);
      expect(present(unauthProc.tree!, "payment-pending")).toBe(false);
      expect(
        present(unauthProc.tree!, "payment-method-pm_must_not_leak_unauth"),
      ).toBe(false);
      expect(f.meGets()).toHaveLength(0);
      expect(f.methodGets()).toHaveLength(0);
      await killProcess(unauthProc.tree!);

      // Case B: Revoked/invalid tokens in SecureStore (401 on /me and /auth/refresh).
      // Any leftover pending bind for that revoked session is also cleared.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      external.stored.set(
        PENDING_BIND_KEY,
        JSON.stringify({
          kind: "payment_bind_pending",
          passengerId: ACCOUNT_A.drtsPassengerId,
          beforeIds: [],
        }),
      );
      f.state.revokeA = true;
      const revokedProc = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(revokedProc.resolvedUrl).toBe("/");
      expect(revokedProc.tree).not.toBeNull();
      expect(present(revokedProc.tree!, "app-login")).toBe(true);
      expect(present(revokedProc.tree!, "native-passenger-application")).toBe(
        false,
      );
      expect(present(revokedProc.tree!, "payment-success")).toBe(false);
      expect(present(revokedProc.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(SESSION_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.methodGets()).toHaveLength(0);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "isolates payment methods and pending bind state to the restored account on cold start after account switch and after logout",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      f.state.methodsA = [method("pm_account_A_card", "4242")];
      f.state.methodsB = [method("pm_account_B_card", "9999")];

      // Process 1: Account A views its card and starts a bind (persisting Account A pending bind), then OS terminates.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const procA = await coldStartWithInitialUrl(null, f);
      await press(procA.tree!, "app-nav-account");
      await press(procA.tree!, "app-nav-payment");
      expect(present(procA.tree!, "payment-method-pm_account_A_card")).toBe(
        true,
      );
      await collectAndStartVerify(
        procA.tree!,
        "sim-cold-opaque-token-switch-A",
      );
      expect(JSON.parse(external.stored.get(PENDING_BIND_KEY)!)).toEqual({
        kind: "payment_bind_pending",
        passengerId: ACCOUNT_A.drtsPassengerId,
        beforeIds: ["pm_account_A_card"],
      });
      await killProcess(procA.tree!);

      // Account switches to B before the cold payment return arrives.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_B));
      const methodGetsBeforeSwitch = f.methodGets().length;
      const procB = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(procB.resolvedUrl).toBe("/");
      expect(present(procB.tree!, "native-passenger-application")).toBe(true);
      expect(f.meGets().at(-1)?.authorization).toBe(
        `Bearer ${PAIR_B.accessToken}`,
      );
      // Foreign pending bind must be cleared and must not auto-open Payment Methods for B.
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(present(procB.tree!, "payment-refresh")).toBe(false);
      expect(present(procB.tree!, "payment-pending")).toBe(false);

      await press(procB.tree!, "app-nav-account");
      await press(procB.tree!, "app-nav-payment");
      const procBMethodGets = f.methodGets().slice(methodGetsBeforeSwitch);
      expect(procBMethodGets.length).toBeGreaterThanOrEqual(2);
      expect(
        procBMethodGets.every(
          (call) => call.authorization === `Bearer ${PAIR_B.accessToken}`,
        ),
      ).toBe(true);
      expect(present(procB.tree!, "payment-method-pm_account_B_card")).toBe(
        true,
      );
      expect(present(procB.tree!, "payment-method-pm_account_A_card")).toBe(
        false,
      );
      expect(present(procB.tree!, "payment-pending")).toBe(false);
      expect(present(procB.tree!, "payment-success")).toBe(false);

      // Logout clears SecureStore (including any Account B pending bind);
      // a subsequent cold payment return stays on login.
      await collectAndStartVerify(
        procB.tree!,
        "sim-cold-opaque-token-logout-B",
      );
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      await press(procB.tree!, "app-nav-account");
      await press(procB.tree!, "account-logout");
      expect(external.stored.has(SESSION_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(present(procB.tree!, "app-login")).toBe(true);
      await killProcess(procB.tree!);

      const methodGetsBeforeLogoutCold = f.methodGets().length;
      const procAfterLogout = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(procAfterLogout.resolvedUrl).toBe("/");
      expect(present(procAfterLogout.tree!, "app-login")).toBe(true);
      expect(
        present(procAfterLogout.tree!, "payment-method-pm_account_B_card"),
      ).toBe(false);
      expect(present(procAfterLogout.tree!, "payment-pending")).toBe(false);
      expect(present(procAfterLogout.tree!, "payment-success")).toBe(false);
      expect(f.methodGets()).toHaveLength(methodGetsBeforeLogoutCold);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F1: persists minimal pending bind before sending POST so an OS kill mid-POST recovers pending state and blocks duplicate POST",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const postGate = deferred<Response>();
      f.state.onBindPost = () => postGate.promise;

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bindPending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-f1-A",
      );

      // POST arrived at httpBoundary and is suspended; pending key must already be persisted.
      expect(f.binds()).toHaveLength(1);
      expect(JSON.parse(external.stored.get(PENDING_BIND_KEY)!)).toEqual({
        kind: "payment_bind_pending",
        passengerId: ACCOUNT_A.drtsPassengerId,
        beforeIds: [],
      });

      // Kill OS process while bind POST is still in flight, then release POST response.
      await killProcess(proc1.tree!);
      await act(async () => {
        postGate.resolve(
          jsonResponse({
            data: {
              status: "action_required",
              next_action_url: PAYMENT_3DS_URL,
            },
          }),
        );
        await bindPending;
        await flush();
      });

      // Restart Account A normally and navigate to Payment Methods with GET still empty.
      f.state.onBindPost = null;
      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");

      expect(JSON.parse(external.stored.get(PENDING_BIND_KEY)!)).toEqual({
        kind: "payment_bind_pending",
        passengerId: ACCOUNT_A.drtsPassengerId,
        beforeIds: [],
      });
      expect(present(proc2.tree!, "payment-outstanding")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      await press(proc2.tree!, "payment-add");
      expect(f.binds()).toHaveLength(1);

      // Server materializes card -> manual refresh confirms and clears pending state.
      f.state.methodsA = [method("pm_f1_card_A", "1234")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_f1_card_A")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(1);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F2a: treats 409 card_limit_exceeded as a definite failure without retaining pending state or showing false success on later unrelated card",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.onBindPost = () =>
        jsonResponse({ error: { code: "card_limit_exceeded" } }, 409);

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bindPending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-f2a-A",
      );
      await act(async () => {
        await bindPending;
        await flush();
      });

      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      await killProcess(proc1.tree!);

      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);

      f.state.methodsA = [method("pm_other_A", "8888")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_other_A")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F2b: treats 400 invalid_credential as a definite failure while keeping 503 payment_unavailable as unknown pending with duplicate-send protection",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.onBindPost = () =>
        jsonResponse({ error: { code: "invalid_credential" } }, 400);

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bindPending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-f2b-invalid",
      );
      await act(async () => {
        await bindPending;
        await flush();
      });

      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      await killProcess(proc1.tree!);

      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);

      f.state.methodsA = [method("pm_other_after_invalid", "7777")];
      await press(proc2.tree!, "payment-refresh");
      expect(
        present(proc2.tree!, "payment-method-pm_other_after_invalid"),
      ).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      await killProcess(proc2.tree!);

      // Unknown 503 payment_unavailable outcome must retain pending state across restart.
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({ error: { code: "payment_unavailable" } }, 503);
      const proc3 = await coldStartWithInitialUrl(null, f);
      const { pending: unknownPending } = await collectAndSubmitBind(
        proc3.tree!,
        "sim-cold-opaque-token-f2b-503",
      );
      await act(async () => {
        await unknownPending;
        await flush();
      });
      expect(present(proc3.tree!, "payment-pending")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      await killProcess(proc3.tree!);

      const proc4 = await coldStartWithInitialUrl(null, f);
      await press(proc4.tree!, "app-nav-account");
      await press(proc4.tree!, "app-nav-payment");
      expect(present(proc4.tree!, "payment-pending")).toBe(true);
      expect(
        proc4.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.binds()).toHaveLength(2);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F3a: reuses verified same-account pending intent on transient read failure and blocks duplicate bind with retryable error when all reads fail",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const proc1 = await coldStartWithInitialUrl(null, f);
      await collectAndStartVerify(proc1.tree!, "sim-cold-opaque-token-f3a");
      expect(f.binds()).toHaveLength(1);
      await killProcess(proc1.tree!);

      // Case 1: Initial restore read succeeds, later pending-key read(s) throw transiently.
      let pendingReads = 0;
      external.onSecureStoreGet = async (key, fallback) => {
        if (key === PENDING_BIND_KEY && ++pendingReads >= 2) {
          throw new Error("transient_secure_store_read_error");
        }
        return fallback();
      };
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      await press(proc2.tree!, "payment-refresh");
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.binds()).toHaveLength(1);
      await killProcess(proc2.tree!);

      // Case 2: Every pending-key read fails on cold start -> blocks add with error, then recovers on refresh.
      external.onSecureStoreGet = async (key, fallback) => {
        if (key === PENDING_BIND_KEY) {
          throw new Error("persistent_secure_store_read_error");
        }
        return fallback();
      };
      const proc3 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=unknown`,
        f,
      );
      expect(present(proc3.tree!, "payment-error")).toBe(true);
      expect(
        proc3.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      external.onSecureStoreGet = null;
      await press(proc3.tree!, "payment-refresh");
      expect(present(proc3.tree!, "payment-pending")).toBe(true);
      expect(present(proc3.tree!, "payment-dismiss-pending")).toBe(true);
      expect(
        proc3.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.binds()).toHaveLength(1);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F3b: blocks bind POST and browser verification when pending key write fails, and succeeds once storage recovers",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const proc1 = await coldStartWithInitialUrl(null, f);
      await press(proc1.tree!, "app-nav-account");
      await press(proc1.tree!, "app-nav-payment");
      await press(proc1.tree!, "payment-add");
      const view = webview(proc1.tree!);
      await sendWebView(view, { type: "ready" });

      external.onSecureStoreSet = async (key, _value, apply) => {
        if (key === PENDING_BIND_KEY) {
          throw new Error("keychain write failed");
        }
        apply();
      };

      const beforeInject = external.injections.length;
      let collectPending!: Promise<void>;
      await act(async () => {
        collectPending = (
          proc1.tree!.root.findByProps({ testID: "payment-bind" }).props as {
            onPress(): Promise<void>;
          }
        ).onPress();
        await flush();
      });
      const captured = /collect\((["'])([^"']+)\1\)/.exec(
        external.injections[beforeInject]!,
      );
      await sendWebView(view, {
        type: "credential",
        requestId: captured![2]!,
        providerToken: "sim-cold-opaque-token-f3b-fail",
      });
      await act(async () => {
        await collectPending;
        await flush();
      });

      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-verify")).toBe(false);
      expect(f.binds()).toHaveLength(0);
      expect(external.browserCalls).toHaveLength(0);

      // Recover storage write and retry with a fresh credential.
      external.onSecureStoreSet = null;
      const beforeRetryInject = external.injections.length;
      await act(async () => {
        collectPending = (
          proc1.tree!.root.findByProps({ testID: "payment-bind" }).props as {
            onPress(): Promise<void>;
          }
        ).onPress();
        await flush();
      });
      const retryCaptured = /collect\((["'])([^"']+)\1\)/.exec(
        external.injections[beforeRetryInject]!,
      );
      await sendWebView(view, {
        type: "credential",
        requestId: retryCaptured![2]!,
        providerToken: "sim-cold-opaque-token-f3b-ok",
      });
      await act(async () => {
        await collectPending;
        await flush();
      });

      expect(f.binds()).toHaveLength(1);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      expect(present(proc1.tree!, "payment-verify")).toBe(true);
      await killProcess(proc1.tree!);

      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "F4: awaits and serializes pending-bind cleanup across account-logout and prevents stale A operations from deleting B's pending key",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const startSpy = vi.spyOn(NativePassengerRuntime.prototype, "start");

      const proc1 = await coldStartWithInitialUrl(null, f);
      const runtime = startSpy.mock.contexts[0] as NativePassengerRuntime;
      const versionA = runtime.getSnapshot().identityVersion;
      const stalePortA = runtime.pendingPaymentBindPort(
        ACCOUNT_A.drtsPassengerId,
        versionA,
      );
      expect(stalePortA).toBeDefined();

      await collectAndStartVerify(proc1.tree!, "sim-cold-opaque-token-f4-A");
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).passengerId,
      ).toBe(ACCOUNT_A.drtsPassengerId);

      // Navigate to Account and hold the logout SecureStore read of PENDING_BIND_KEY.
      await press(proc1.tree!, "app-nav-account");
      const logoutReadGate = deferred<string | null>();
      let pausedOldRead = false;
      external.onSecureStoreGet = async (key, fallback) => {
        if (key === PENDING_BIND_KEY && !pausedOldRead) {
          pausedOldRead = true;
          return logoutReadGate.promise;
        }
        return fallback();
      };

      let logoutPending!: Promise<void>;
      await act(async () => {
        logoutPending = (
          proc1.tree!.root.findByProps({ testID: "account-logout" }).props as {
            onPress(): Promise<void>;
          }
        ).onPress();
        await flush();
      });

      // Logout must await pending-bind cleanup before exposing the login screen.
      expect(pausedOldRead).toBe(true);
      expect(present(proc1.tree!, "app-login")).toBe(false);

      // Release A's logout read and complete sign-out.
      external.onSecureStoreGet = null;
      await act(async () => {
        logoutReadGate.resolve(
          JSON.stringify({
            kind: "payment_bind_pending",
            passengerId: ACCOUNT_A.drtsPassengerId,
            beforeIds: [],
          }),
        );
        await logoutPending;
        await flush();
      });
      expect(present(proc1.tree!, "app-login")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);

      // Account B adopts session, authenticates, and binds a card.
      await act(async () => {
        await runtime.session.adopt(PAIR_B);
        const accountB = await runtime.passenger.getAccount();
        await runtime.authenticate(accountB);
        await flush();
      });
      await collectAndStartVerify(proc1.tree!, "sim-cold-opaque-token-f4-B");
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).passengerId,
      ).toBe(ACCOUNT_B.drtsPassengerId);

      // Stale A port operations must not clear or overwrite B's pending key.
      await stalePortA!.clear();
      await expect(
        stalePortA!.write({ beforeIds: ["stale-A"] }),
      ).rejects.toThrow();
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).passengerId,
      ).toBe(ACCOUNT_B.drtsPassengerId);

      // Also verify delayed cleanup from a stale signedOut/sessionUnavailable cannot delete B's key.
      await runtime.signedOut({ reason: "logout", message: "stale" }, versionA);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).passengerId,
      ).toBe(ACCOUNT_B.drtsPassengerId);

      // Cold-start B on payment return -> B still recovers pending state and blocks duplicate bind.
      await killProcess(proc1.tree!);
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R1a: late 409 card_limit_exceeded from an earlier dismissed bind does not delete a subsequent bind's pending key",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      const post1Gate = deferred<Response>();
      f.state.onBindPost = () => post1Gate.promise;

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r1a-first",
      );
      expect(f.binds()).toHaveLength(1);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Navigate away and re-enter Payment Methods, dismiss the first pending state, and start a second bind.
      await press(proc1.tree!, "app-nav-account");
      await press(proc1.tree!, "app-nav-payment");
      await press(proc1.tree!, "payment-dismiss-pending");
      f.state.onBindPost = null;
      await collectAndStartVerify(
        proc1.tree!,
        "sim-cold-opaque-token-r1a-second",
      );
      expect(f.binds()).toHaveLength(2);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Late 409 from the first POST must not delete the second bind's pending key.
      await act(async () => {
        post1Gate.resolve(
          jsonResponse({ error: { code: "card_limit_exceeded" } }, 409),
        );
        await bind1Pending;
        await flush();
      });
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      await killProcess(proc1.tree!);
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(present(proc2.tree!, "payment-dismiss-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.binds()).toHaveLength(2);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R1b: late completed response from an earlier dismissed bind does not overwrite a subsequent bind's pending key with stale expectedId",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      const post1Gate = deferred<Response>();
      f.state.onBindPost = () => post1Gate.promise;

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r1b-first",
      );
      await press(proc1.tree!, "app-nav-account");
      await press(proc1.tree!, "app-nav-payment");
      await press(proc1.tree!, "payment-dismiss-pending");
      f.state.onBindPost = null;
      await collectAndStartVerify(
        proc1.tree!,
        "sim-cold-opaque-token-r1b-second",
      );
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Late completed from bind #1 must not inject pm_r1_first as expectedId on bind #2.
      await act(async () => {
        post1Gate.resolve(
          jsonResponse({
            data: {
              status: "completed",
              method: method("pm_r1_first", "1111"),
            },
          }),
        );
        await bind1Pending;
        await flush();
      });
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBeUndefined();

      await killProcess(proc1.tree!);
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);

      f.state.methodsA = [method("pm_r1_second", "2222")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_r1_second")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R2a: re-entered payment screen syncs on refresh when in-flight bind resolves with 400 invalid_credential so later unrelated card does not show false success",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      const post1Gate = deferred<Response>();
      f.state.onBindPost = () => post1Gate.promise;

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r2a",
      );
      await press(proc1.tree!, "app-nav-account");
      await press(proc1.tree!, "app-nav-payment");
      expect(present(proc1.tree!, "payment-pending")).toBe(true);

      await act(async () => {
        post1Gate.resolve(
          jsonResponse({ error: { code: "invalid_credential" } }, 400),
        );
        await bind1Pending;
        await flush();
      });
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);

      await press(proc1.tree!, "payment-refresh");
      expect(present(proc1.tree!, "payment-pending")).toBe(false);
      expect(
        proc1.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);
      expect(present(proc1.tree!, "payment-success")).toBe(false);

      f.state.methodsA = [method("pm_r2_other", "3333")];
      await press(proc1.tree!, "payment-refresh");
      expect(present(proc1.tree!, "payment-method-pm_r2_other")).toBe(true);
      expect(present(proc1.tree!, "payment-success")).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R2b: re-entered payment screen syncs expectedId from late completed POST so an unrelated card cannot falsely confirm success",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      const post1Gate = deferred<Response>();
      f.state.onBindPost = () => post1Gate.promise;

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r2b",
      );
      await press(proc1.tree!, "app-nav-account");
      await press(proc1.tree!, "app-nav-payment");
      expect(present(proc1.tree!, "payment-pending")).toBe(true);

      await act(async () => {
        post1Gate.resolve(
          jsonResponse({
            data: {
              status: "completed",
              method: method("pm_r2_expected", "4444"),
            },
          }),
        );
        await bind1Pending;
        await flush();
      });
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBe("pm_r2_expected");

      // Unrelated card must NOT resolve expectedId = pm_r2_expected.
      f.state.methodsA = [method("pm_r2_other", "5555")];
      await press(proc1.tree!, "payment-refresh");
      expect(present(proc1.tree!, "payment-method-pm_r2_other")).toBe(true);
      expect(present(proc1.tree!, "payment-success")).toBe(false);
      expect(present(proc1.tree!, "payment-pending")).toBe(true);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBe("pm_r2_expected");

      // Only the expected card ID confirms success and clears pending state.
      f.state.methodsA = [
        { ...method("pm_r2_other", "5555"), is_default: false },
        method("pm_r2_expected", "4444"),
      ];
      await press(proc1.tree!, "payment-refresh");
      expect(present(proc1.tree!, "payment-success")).toBe(true);
      expect(present(proc1.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R3a: transient SecureStore delete failure on 400 invalid_credential retries cleanly so restart does not resurrect pending or falsely confirm unrelated card",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({ error: { code: "invalid_credential" } }, 400);

      let deleteAttempts = 0;
      external.onSecureStoreDelete = async (key, apply) => {
        if (key === PENDING_BIND_KEY && ++deleteAttempts === 1) {
          throw new Error("transient_delete_error");
        }
        apply();
      };

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bindPending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r3a",
      );
      await act(async () => {
        await bindPending;
        await flush();
      });

      expect(deleteAttempts).toBeGreaterThanOrEqual(2);
      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);

      external.onSecureStoreDelete = null;
      await killProcess(proc1.tree!);

      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);

      f.state.methodsA = [method("pm_r3a_other", "6666")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_r3a_other")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R3b: transient SecureStore set failure when writing expectedId after completed POST retries cleanly so restart enforces expectedId rather than confirming unrelated card",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3b_expected", "7777"),
          },
        });

      let expectedWriteAttempts = 0;
      external.onSecureStoreSet = async (key, value, apply) => {
        if (
          key === PENDING_BIND_KEY &&
          value.includes("pm_r3b_expected") &&
          ++expectedWriteAttempts === 1
        ) {
          throw new Error("transient_expected_write_error");
        }
        apply();
      };

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bindPending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r3b",
      );
      await act(async () => {
        await bindPending;
        await flush();
      });

      expect(expectedWriteAttempts).toBeGreaterThanOrEqual(2);
      expect(present(proc1.tree!, "payment-pending")).toBe(true);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBe("pm_r3b_expected");

      external.onSecureStoreSet = null;
      await killProcess(proc1.tree!);

      f.state.methodsA = [method("pm_r3b_other", "8888")];
      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-method-pm_r3b_other")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Control: once pm_r3b_expected materializes, refresh confirms success and clears key.
      f.state.methodsA = [
        { ...method("pm_r3b_other", "8888"), is_default: false },
        method("pm_r3b_expected", "7777"),
      ];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-success")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R3c: persistent SecureStore set failure when writing expectedId after completed POST never confirms unrelated card after process kill (both expectedId-only and all-set failures), while preserving in-process retry and pm_expected contrast",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3c_expected", "7777"),
          },
        });

      // Part 1: Exact Pi scenario — initial { beforeIds: [] } write succeeds, then every
      // SecureStore set containing pm_r3c_expected throws persistently.
      let expectedWriteAttempts = 0;
      external.onSecureStoreSet = async (key, value, apply) => {
        if (key === PENDING_BIND_KEY && value.includes("pm_r3c_expected")) {
          expectedWriteAttempts += 1;
          throw new Error("persistent_expected_write_error");
        }
        apply();
      };

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r3c-1",
      );
      await act(async () => {
        await bind1Pending;
        await flush();
      });

      expect(expectedWriteAttempts).toBeGreaterThanOrEqual(3);
      expect(present(proc1.tree!, "payment-pending")).toBe(true);
      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-success")).toBe(false);
      expect(f.binds()).toHaveLength(1);

      await killProcess(proc1.tree!);
      external.onSecureStoreSet = null;

      // Restart Account A with GET initially empty, then unrelated card pm_r3c_other arrives.
      const proc2 = await coldStartWithInitialUrl(null, f);
      await press(proc2.tree!, "app-nav-account");
      await press(proc2.tree!, "app-nav-payment");
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(present(proc2.tree!, "payment-dismiss-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(f.binds()).toHaveLength(1);

      f.state.methodsA = [method("pm_r3c_other", "8888")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_r3c_other")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Because expectedId never persisted before kill, even seeing pm_r3c_expected after
      // restart remains manual-confirm-only until user dismisses pending state.
      f.state.methodsA = [
        { ...method("pm_r3c_other", "8888"), is_default: false },
        method("pm_r3c_expected", "7777"),
      ];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_r3c_expected")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);

      await press(proc2.tree!, "payment-dismiss-pending");
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(1);
      await killProcess(proc2.tree!);

      // Part 2: Persistent failure of ALL setItemAsync calls on PENDING_BIND_KEY after
      // initial pre-send write (while deleteItemAsync works).
      f.state.methodsA = [];
      const bindsBeforePart2 = f.binds().length;
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3c_allset_expected", "7777"),
          },
        });
      let pendingWrites = 0;
      external.onSecureStoreSet = async (key, _value, apply) => {
        if (key === PENDING_BIND_KEY && ++pendingWrites >= 2) {
          throw new Error("persistent_all_set_error");
        }
        apply();
      };

      const proc3 = await coldStartWithInitialUrl(null, f);
      const { pending: bind3Pending } = await collectAndSubmitBind(
        proc3.tree!,
        "sim-cold-opaque-token-r3c-2",
      );
      await act(async () => {
        await bind3Pending;
        await flush();
      });

      expect(present(proc3.tree!, "payment-pending")).toBe(true);
      expect(present(proc3.tree!, "payment-error")).toBe(true);
      expect(present(proc3.tree!, "payment-success")).toBe(false);
      expect(f.binds()).toHaveLength(bindsBeforePart2 + 1);

      await killProcess(proc3.tree!);
      external.onSecureStoreSet = null;

      const proc4 = await coldStartWithInitialUrl(null, f);
      await press(proc4.tree!, "app-nav-account");
      await press(proc4.tree!, "app-nav-payment");
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      expect(present(proc4.tree!, "payment-outstanding")).toBe(true);
      expect(present(proc4.tree!, "payment-pending")).toBe(true);
      expect(present(proc4.tree!, "payment-dismiss-pending")).toBe(true);
      expect(
        proc4.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      await press(proc4.tree!, "payment-add");
      expect(f.binds()).toHaveLength(bindsBeforePart2 + 1);

      f.state.methodsA = [method("pm_r3c_allset_other", "9999")];
      await press(proc4.tree!, "payment-refresh");
      expect(present(proc4.tree!, "payment-method-pm_r3c_allset_other")).toBe(
        true,
      );
      expect(present(proc4.tree!, "payment-success")).toBe(false);
      expect(present(proc4.tree!, "payment-pending")).toBe(true);
      expect(
        proc4.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      await press(proc4.tree!, "payment-dismiss-pending");
      expect(present(proc4.tree!, "payment-pending")).toBe(false);
      expect(
        proc4.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(bindsBeforePart2 + 1);
      await killProcess(proc4.tree!);

      // Part 3: Contrast control — in-process refresh after storage recovers persists
      // expectedId, ignores unrelated pm_r3c_ctrl_other, and confirms only pm_r3c_ctrl_expected.
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3c_ctrl_expected", "7777"),
          },
        });
      external.onSecureStoreSet = async (key, value, apply) => {
        if (
          key === PENDING_BIND_KEY &&
          value.includes("pm_r3c_ctrl_expected")
        ) {
          throw new Error("temporary_expected_write_error");
        }
        apply();
      };

      const proc5 = await coldStartWithInitialUrl(null, f);
      const { pending: bind5Pending } = await collectAndSubmitBind(
        proc5.tree!,
        "sim-cold-opaque-token-r3c-3",
      );
      await act(async () => {
        await bind5Pending;
        await flush();
      });
      expect(present(proc5.tree!, "payment-pending")).toBe(true);
      expect(present(proc5.tree!, "payment-error")).toBe(true);
      await press(proc5.tree!, "payment-back");

      external.onSecureStoreSet = null;
      f.state.methodsA = [method("pm_r3c_ctrl_other", "3333")];
      await press(proc5.tree!, "payment-refresh");
      expect(present(proc5.tree!, "payment-method-pm_r3c_ctrl_other")).toBe(
        true,
      );
      expect(present(proc5.tree!, "payment-success")).toBe(false);
      expect(present(proc5.tree!, "payment-pending")).toBe(true);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBe("pm_r3c_ctrl_expected");

      await killProcess(proc5.tree!);
      const proc6 = await coldStartWithInitialUrl(null, f);
      await press(proc6.tree!, "app-nav-account");
      await press(proc6.tree!, "app-nav-payment");
      expect(present(proc6.tree!, "payment-method-pm_r3c_ctrl_other")).toBe(
        true,
      );
      expect(present(proc6.tree!, "payment-success")).toBe(false);
      expect(present(proc6.tree!, "payment-pending")).toBe(true);

      f.state.methodsA = [
        { ...method("pm_r3c_ctrl_other", "3333"), is_default: false },
        method("pm_r3c_ctrl_expected", "7777"),
      ];
      await press(proc6.tree!, "payment-refresh");
      expect(present(proc6.tree!, "payment-method-pm_r3c_ctrl_expected")).toBe(
        true,
      );
      expect(present(proc6.tree!, "payment-success")).toBe(true);
      expect(present(proc6.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R4: cold payment return after account switch stays on home even if first pending-key read throws, while preserving same-account transient read recovery",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      f.state.methodsA = [method("pm_r4_A_card", "4242")];
      f.state.methodsB = [method("pm_r4_B_card", "9999")];

      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      const procA = await coldStartWithInitialUrl(null, f);
      await collectAndStartVerify(procA.tree!, "sim-cold-opaque-token-r4-A");
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).passengerId,
      ).toBe(ACCOUNT_A.drtsPassengerId);
      await killProcess(procA.tree!);

      // Switch to Account B and make the very first pending-key read throw once.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_B));
      let pendingReadsB = 0;
      external.onSecureStoreGet = async (key, fallback) => {
        if (key === PENDING_BIND_KEY && ++pendingReadsB === 1) {
          throw new Error("transient_read_error_on_cold_return");
        }
        return fallback();
      };
      const procB = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(present(procB.tree!, "native-passenger-application")).toBe(true);
      expect(present(procB.tree!, "payment-refresh")).toBe(false);
      expect(present(procB.tree!, "payment-pending")).toBe(false);
      expect(present(procB.tree!, "payment-method-pm_r4_A_card")).toBe(false);
      await killProcess(procB.tree!);

      // Same-account transient first read failure recovers pending state on payment return.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      external.stored.set(
        PENDING_BIND_KEY,
        JSON.stringify({
          kind: "payment_bind_pending",
          passengerId: ACCOUNT_A.drtsPassengerId,
          beforeIds: ["pm_r4_A_card"],
        }),
      );
      let pendingReadsA = 0;
      external.onSecureStoreGet = async (key, fallback) => {
        if (key === PENDING_BIND_KEY && ++pendingReadsA === 1) {
          throw new Error("transient_read_error_same_account");
        }
        return fallback();
      };
      const procA2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=unknown`,
        f,
      );
      expect(present(procA2.tree!, "payment-refresh")).toBe(true);
      expect(present(procA2.tree!, "payment-pending")).toBe(true);
      expect(
        procA2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "R3d: persistent all-key SecureStore set failure after pre-send write preserves manual-confirm pending record after kill/empty-GET, blocks duplicate POST, preserves isolation and recovery/no-ID controls",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      f.state.methodsB = [method("pm_r3d_B_card", "4444")];
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3d_expected", "7777"),
          },
        });

      // Primary negative repro: initial pre-send write succeeds, then ALL SecureStore.setItemAsync
      // calls (across every key) throw persistently while deleteItemAsync succeeds.
      let preSendDone = false;
      external.onSecureStoreSet = async (_key, _value, apply) => {
        if (preSendDone) {
          throw new Error("persistent_all_key_set_error");
        }
        apply();
        if (external.stored.has(PENDING_BIND_KEY)) {
          preSendDone = true;
        }
      };

      const proc1 = await coldStartWithInitialUrl(null, f);
      const { pending: bind1Pending } = await collectAndSubmitBind(
        proc1.tree!,
        "sim-cold-opaque-token-r3d-1",
      );
      await act(async () => {
        await bind1Pending;
        await flush();
      });

      expect(present(proc1.tree!, "payment-pending")).toBe(true);
      expect(present(proc1.tree!, "payment-error")).toBe(true);
      expect(present(proc1.tree!, "payment-success")).toBe(false);
      expect(f.binds()).toHaveLength(1);

      await killProcess(proc1.tree!);
      external.onSecureStoreSet = null;

      // Cold return as same Account A with empty GET: must restore pending/outstanding,
      // keep PENDING_BIND_KEY without auto-confirm marker, and block duplicate POST.
      const proc2 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc2.tree!, "payment-refresh")).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);
      expect(external.stored.has(PENDING_BIND_AUTO_KEY)).toBe(false);
      expect(present(proc2.tree!, "payment-outstanding")).toBe(true);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(present(proc2.tree!, "payment-dismiss-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      await press(proc2.tree!, "payment-add");
      expect(f.binds()).toHaveLength(1);

      // Unrelated card arriving later must NOT falsely confirm payment-success.
      f.state.methodsA = [method("pm_r3d_other", "9999")];
      await press(proc2.tree!, "payment-refresh");
      expect(present(proc2.tree!, "payment-method-pm_r3d_other")).toBe(true);
      expect(present(proc2.tree!, "payment-success")).toBe(false);
      expect(present(proc2.tree!, "payment-pending")).toBe(true);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(true);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(true);

      // Manual dismissal clears pending record and re-enables payment-add.
      await press(proc2.tree!, "payment-dismiss-pending");
      expect(present(proc2.tree!, "payment-pending")).toBe(false);
      expect(
        proc2.tree!.root.findByProps({ testID: "payment-add" }).props.disabled,
      ).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_AUTO_KEY)).toBe(false);
      expect(f.binds()).toHaveLength(1);
      await killProcess(proc2.tree!);

      // Account isolation: repeat all-key set failure + kill for A, then switch to B on cold return.
      f.state.methodsA = [];
      preSendDone = false;
      external.onSecureStoreSet = async (_key, _value, apply) => {
        if (preSendDone) {
          throw new Error("persistent_all_key_set_error_iso");
        }
        apply();
        if (external.stored.has(PENDING_BIND_KEY)) {
          preSendDone = true;
        }
      };
      const proc3 = await coldStartWithInitialUrl(null, f);
      const { pending: bind3Pending } = await collectAndSubmitBind(
        proc3.tree!,
        "sim-cold-opaque-token-r3d-iso",
      );
      await act(async () => {
        await bind3Pending;
        await flush();
      });
      await killProcess(proc3.tree!);
      external.onSecureStoreSet = null;

      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_B));
      const procB = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_AUTO_KEY)).toBe(false);
      expect(present(procB.tree!, "payment-refresh")).toBe(false);
      expect(present(procB.tree!, "payment-pending")).toBe(false);
      expect(present(procB.tree!, "payment-method-pm_r3d_expected")).toBe(
        false,
      );
      await killProcess(procB.tree!);

      // Contrast control 1: in-process storage recovery after all-key set failure persists
      // expectedId on refresh, rejects pm_r3d_ctrl_other, and confirms only pm_r3d_ctrl_expected.
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      f.state.methodsA = [];
      f.state.onBindPost = () =>
        jsonResponse({
          data: {
            status: "completed",
            method: method("pm_r3d_ctrl_expected", "7777"),
          },
        });
      preSendDone = false;
      external.onSecureStoreSet = async (_key, _value, apply) => {
        if (preSendDone) {
          throw new Error("temporary_all_key_set_error");
        }
        apply();
        if (external.stored.has(PENDING_BIND_KEY)) {
          preSendDone = true;
        }
      };
      const proc5 = await coldStartWithInitialUrl(null, f);
      const { pending: bind5Pending } = await collectAndSubmitBind(
        proc5.tree!,
        "sim-cold-opaque-token-r3d-ctrl",
      );
      await act(async () => {
        await bind5Pending;
        await flush();
      });
      await press(proc5.tree!, "payment-back");

      external.onSecureStoreSet = null;
      f.state.methodsA = [method("pm_r3d_ctrl_other", "3333")];
      await press(proc5.tree!, "payment-refresh");
      expect(present(proc5.tree!, "payment-method-pm_r3d_ctrl_other")).toBe(
        true,
      );
      expect(present(proc5.tree!, "payment-success")).toBe(false);
      expect(present(proc5.tree!, "payment-pending")).toBe(true);
      expect(
        JSON.parse(external.stored.get(PENDING_BIND_KEY)!).expectedId,
      ).toBe("pm_r3d_ctrl_expected");

      f.state.methodsA = [
        { ...method("pm_r3d_ctrl_other", "3333"), is_default: false },
        method("pm_r3d_ctrl_expected", "7777"),
      ];
      await press(proc5.tree!, "payment-refresh");
      expect(present(proc5.tree!, "payment-success")).toBe(true);
      expect(present(proc5.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_AUTO_KEY)).toBe(false);
      await killProcess(proc5.tree!);

      // Contrast control 2: no-ID 3DS action_required + kill still auto-confirms on cold return
      // and clears both PENDING_BIND_KEY and PENDING_BIND_AUTO_KEY.
      f.state.methodsA = [];
      f.state.onBindPost = null;
      const proc6 = await coldStartWithInitialUrl(null, f);
      await collectAndStartVerify(
        proc6.tree!,
        "sim-cold-opaque-token-r3d-noid",
      );
      await killProcess(proc6.tree!);

      f.state.methodsA = [method("pm_r3d_noid", "5555")];
      const proc7 = await coldStartWithInitialUrl(
        `${PAYMENT_RETURN}?ecpay_3ds=completed`,
        f,
      );
      expect(present(proc7.tree!, "payment-method-pm_r3d_noid")).toBe(true);
      expect(present(proc7.tree!, "payment-success")).toBe(true);
      expect(present(proc7.tree!, "payment-pending")).toBe(false);
      expect(external.stored.has(PENDING_BIND_KEY)).toBe(false);
      expect(external.stored.has(PENDING_BIND_AUTO_KEY)).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );
});

describe("An App that Android ended while its screen stayed among the recent apps", () => {
  const LINK = `${PAYMENT_RETURN}?ecpay_3ds=completed`;
  const LOGIN_LINK = `${CALLBACK}?code=old-code&state=old-state`;
  const onPaymentScreen = (tree: Renderer) => present(tree, "payment-refresh");
  const onHomeScreen = (tree: Renderer) =>
    present(tree, "native-passenger-application") &&
    present(tree, "app-nav-account") &&
    !onPaymentScreen(tree);

  /** Signed in, one binding waiting for 3DS, and the 3DS page open. */
  async function appWaitingFor3ds() {
    const f = httpBoundary();
    external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
    f.state.methodsA = [method("pm_before", "1111")];
    const { tree } = await coldStartWithInitialUrl(null, f);
    const { verifyPending } = await collectAndStartVerify(
      tree!,
      "sim-cold-opaque-token-ended",
    );
    return { f, tree: tree!, verifyPending };
  }

  it.each([
    ["from the home screen", null],
    ["by an older sign-in link", LOGIN_LINK],
  ])(
    "opens the payment screen from the link when the App was first opened %s",
    { timeout: 15_000 },
    async (_how, firstOpenedBy) => {
      const { f, tree } = await appWaitingFor3ds();
      await killProcess(tree);
      const reads = f.methodGets().length;

      const back = await coldStartWithInitialUrl(firstOpenedBy, f, LINK);
      expect(onPaymentScreen(back.tree!)).toBe(true);
      expect(f.methodGets().slice(reads)).toEqual([
        expect.objectContaining({
          authorization: `Bearer ${PAIR_A.accessToken}`,
        }),
      ]);
      // The link says "completed"; the server has no new card.
      expect(present(back.tree!, "payment-method-pm_before")).toBe(true);
      expect(present(back.tree!, "payment-pending")).toBe(true);
      expect(present(back.tree!, "payment-success")).toBe(false);
      f.state.methodsA.push({
        ...method("pm_after", "2222"),
        is_default: false,
      });
      await press(back.tree!, "payment-refresh");
      expect(present(back.tree!, "payment-success")).toBe(true);

      // Ended again and opened from the recent apps: as it was first opened.
      await killProcess(back.tree!);
      const again = await coldStartWithInitialUrl(firstOpenedBy, f);
      expect(onHomeScreen(again.tree!)).toBe(true);
      expect(f.binds()).toHaveLength(1);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "uses the link that first opened the App only once, until the App opens another 3DS page",
    { timeout: 15_000 },
    async () => {
      const { f, tree } = await appWaitingFor3ds();
      await killProcess(tree);
      const byLink = await coldStartWithInitialUrl(LINK, f);
      expect(onPaymentScreen(byLink.tree!)).toBe(true);

      // Twice: the old link must not come back later either.
      let current = byLink.tree!;
      for (let time = 0; time < 2; time += 1) {
        await killProcess(current);
        const reopened = await coldStartWithInitialUrl(LINK, f);
        current = reopened.tree!;
        expect(onHomeScreen(current)).toBe(true);
      }
      // The binding is still unconfirmed, and the passenger can find it.
      await press(current, "app-nav-account");
      await press(current, "app-nav-payment");
      expect(present(current, "payment-pending")).toBe(true);
      expect(present(current, "payment-success")).toBe(false);

      // The next 3DS page returns with the same link.
      await press(current, "payment-dismiss-pending");
      await collectAndStartVerify(current, "sim-cold-opaque-token-ended-2");
      await killProcess(current);
      const next = await coldStartWithInitialUrl(LINK, f, LINK);
      expect(onPaymentScreen(next.tree!)).toBe(true);
      expect(present(next.tree!, "payment-pending")).toBe(true);
      expect(present(next.tree!, "payment-success")).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "does not use a link again that the running App already returned with",
    { timeout: 15_000 },
    async () => {
      const { f, tree, verifyPending } = await appWaitingFor3ds();
      await receiveLink(LINK);
      await act(async () => {
        await verifyPending;
        await flush();
      });
      expect(external.browserResults).toEqual([{ type: "success", url: LINK }]);
      expect(present(tree, "payment-pending")).toBe(true);

      // Only the screen is made again; the process, and its last link, remain.
      await act(async () => {
        tree.unmount();
        await flush();
      });
      mounted.splice(mounted.indexOf(tree), 1);
      const remade = await coldStartWithInitialUrl(null, f, LINK);
      expect(onHomeScreen(remade.tree!)).toBe(true);
      // Android may also keep that link as the one that opened the App.
      await killProcess(remade.tree!);
      const reopened = await coldStartWithInitialUrl(LINK, f);
      expect(onHomeScreen(reopened.tree!)).toBe(true);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it(
    "does not open the payment screen after a later sign-in when nobody was signed in",
    { timeout: 15_000 },
    async () => {
      const f = httpBoundary();
      const signedOut = await coldStartWithInitialUrl(LINK, f);
      expect(present(signedOut.tree!, "app-login")).toBe(true);
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      await killProcess(signedOut.tree!);
      const reopened = await coldStartWithInitialUrl(LINK, f);
      expect(onHomeScreen(reopened.tree!)).toBe(true);

      // The same when the saved session turns out to be revoked.
      await killProcess(reopened.tree!);
      const other = `${PAYMENT_RETURN}?ecpay_3ds=failed`;
      f.state.revokeA = true;
      const revoked = await coldStartWithInitialUrl(other, f);
      expect(present(revoked.tree!, "app-login")).toBe(true);
      f.state.revokeA = false;
      external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
      await killProcess(revoked.tree!);
      const later = await coldStartWithInitialUrl(other, f);
      expect(onHomeScreen(later.tree!)).toBe(true);
      expect(f.state.unexpected).toEqual([]);
    },
  );

  it("opens sign-in from a sign-in link, and never the payment screen", async () => {
    const f = httpBoundary();
    for (const firstOpenedBy of [null, LINK]) {
      const back = await coldStartWithInitialUrl(firstOpenedBy, f, LOGIN_LINK);
      expect(back.resolvedUrl).toBe(
        firstOpenedBy === null ? "drtspassenger:///" : "/",
      );
      expect(present(back.tree!, "app-login")).toBe(true);
      expect(onPaymentScreen(back.tree!)).toBe(false);
      await killProcess(back.tree!);
    }
    expect(f.methodGets()).toHaveLength(0);
    // Signed in, the last link still decides: this one is not a payment return.
    external.stored.set(SESSION_KEY, JSON.stringify(PAIR_A));
    const signedIn = await coldStartWithInitialUrl(LINK, f, LOGIN_LINK);
    expect(onHomeScreen(signedIn.tree!)).toBe(true);
    expect(f.state.unexpected).toEqual([]);
  });

  it(
    "still opens the payment screen when the phone cannot remember used links",
    { timeout: 15_000 },
    async () => {
      const USED = "drts.passenger.payment.return.v1";
      const { f, tree } = await appWaitingFor3ds();
      await killProcess(tree);
      const refuse = async (key: string) => {
        if (key === USED) throw new Error("secure_store_unavailable");
      };
      external.onSecureStoreGet = async (key, fallback) => {
        await refuse(key);
        return fallback();
      };
      external.onSecureStoreSet = async (key, _value, apply) => {
        await refuse(key);
        apply();
      };
      const back = await coldStartWithInitialUrl(null, f, LINK);
      expect(onPaymentScreen(back.tree!)).toBe(true);
      expect(present(back.tree!, "payment-pending")).toBe(true);
      expect(present(back.tree!, "payment-success")).toBe(false);
      expect(f.state.unexpected).toEqual([]);
    },
  );
});
