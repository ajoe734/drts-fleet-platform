import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExpoConfig } from "expo/config";
import type {
  ExportedConfig,
  ExportedConfigWithProps,
} from "expo/config-plugins";
import { PassengerNativeAuthClient } from "@drts/passenger-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// GREEN-only: these modules are new configuration wiring, not causal RED inputs.
// Only stat metadata is simulated. The repo plugin and the installed RNFirebase
// helpers really register mods; no mod is invoked and no prebuild/native build runs.
const external = vi.hoisted(() => ({
  regularFiles: new Set<string>(),
  directories: new Set<string>(),
  statCalls: [] as string[],
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  statSync(path: import("node:fs").PathLike) {
    const filename = String(path);
    external.statCalls.push(filename);
    if (external.regularFiles.has(filename)) return { isFile: () => true };
    if (external.directories.has(filename)) return { isFile: () => false };
    throw new Error("SIM stat: file absent or inaccessible");
  },
}));

import passengerAppConfig from "../../../app.config";
import { readNativePassengerBootstrapConfig } from "../../../lib/config";

const appRoot = fileURLToPath(new URL("../../../", import.meta.url));
const requireApp = createRequire(
  new URL("../../../package.json", import.meta.url),
);
const { compileModsAsync, withStaticPlugin } = requireApp(
  "expo/config-plugins",
) as Pick<
  typeof import("expo/config-plugins"),
  "compileModsAsync" | "withStaticPlugin"
>;
const plugin = "./plugins/with-passenger-firebase.cjs";
const ANDROID_FILE = "/sim-native-build/google-services.json";
const IOS_FILE = "/sim-native-build/GoogleService-Info.plist";
const LEGAL_PREFIXES = [
  "EXPO_PUBLIC_PASSENGER_",
  "EXPO_PUBLIC_",
  "NEXT_PUBLIC_",
] as const;
const LEGAL_POLICY = {
  TERMS_URL: "https://legal.example.invalid/terms",
  PRIVACY_URL: "https://legal.example.invalid/privacy",
  TERMS_VERSION: "sim-terms-v1",
  PRIVACY_VERSION: "sim-privacy-v1",
};
type LegalItem = keyof typeof LEGAL_POLICY;
const LEGAL_ITEMS = Object.keys(LEGAL_POLICY) as LegalItem[];
const LEGAL_URLS = ["TERMS_URL", "PRIVACY_URL"] as const;
const LEGAL_VERSIONS = ["TERMS_VERSION", "PRIVACY_VERSION"] as const;
/** All four settings under their first-choice names. */
const LEGAL_ENVIRONMENT = Object.fromEntries(
  LEGAL_ITEMS.map((item) => [LEGAL_PREFIXES[0] + item, LEGAL_POLICY[item]]),
);
const envKeys = [
  ...LEGAL_PREFIXES.flatMap((prefix) =>
    LEGAL_ITEMS.map((item) => prefix + item),
  ),
  "PASSENGER_GOOGLE_SERVICES_ANDROID_FILE",
  "PASSENGER_GOOGLE_SERVICES_IOS_FILE",
  "PASSENGER_IOS_APS_ENVIRONMENT",
  "GOOGLE_MAPS_ANDROID_KEY",
  "EXPO_PUBLIC_PASSENGER_MODE",
  "EXPO_PUBLIC_PASSENGER_API_BASE_URL",
  "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
  "EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION",
];

function register(config: ExpoConfig): ExportedConfig {
  // Expo's actual loader resolves the repo-owned CJS plugin from the app root.
  // RNFirebase package/plugin modules are not mocked or replaced by fake helpers.
  return withStaticPlugin(config, { plugin, projectRoot: appRoot });
}
function originalIdentity(config: ExpoConfig) {
  expect(config).toMatchObject({
    name: "智行乘客",
    slug: "drts-passenger-app",
    version: "0.1.0",
    scheme: "drtspassenger",
    orientation: "portrait",
    userInterfaceStyle: "light",
    icon: "./assets/icon.png",
    ios: {
      bundleIdentifier: "com.cctechsupport.drts.passenger",
      supportsTablet: true,
    },
    android: {
      package: "com.cctechsupport.drts.passenger",
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#0D9488",
      },
    },
  });
  expect(config.plugins?.slice(0, 2)).toEqual([
    "expo-router",
    ["expo-secure-store", { faceIDPermission: false }],
  ]);
  expect(config.plugins).toContainEqual([
    "expo-build-properties",
    { ios: { useFrameworks: "static" } },
  ]);
  expect(config.plugins).toContain(plugin);
}
function notificationMetadata(config: ExpoConfig) {
  return config.extra?.passengerNativeNotifications;
}
function keys(config: ExportedConfig, platform: "ios" | "android") {
  return Object.keys(config.mods?.[platform] ?? {}).sort();
}
function expectRegistered(config: ExportedConfig, platform: "ios" | "android") {
  for (const mod of Object.values(config.mods?.[platform] ?? {}))
    expect(typeof mod).toBe("function");
}

beforeEach(() => {
  external.regularFiles.clear();
  external.directories.clear();
  external.statCalls.length = 0;
  for (const key of envKeys) vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

const HEALTH_PATH = "/health";
const PROVIDERS_PATH = "/api/passenger-app/auth/providers";
type ApiAnswer = {
  status?: number;
  body?: string;
  fault?: "refused" | "silent" | "stalled body";
};
type ApiAnswers = Record<typeof HEALTH_PATH | typeof PROVIDERS_PATH, ApiAnswer>;
type ApiRequest = {
  url: string;
  method: string;
  headers: string[];
  credentials?: string;
  redirect?: string;
  timeoutMs?: number;
};
const PRODUCTION_API: ApiAnswers = {
  [HEALTH_PATH]: { body: JSON.stringify({ environment: "production" }) },
  [PROVIDERS_PATH]: {
    body: JSON.stringify({ data: { providers: ["email"] } }),
  },
};

/**
 * Runs in the child before the build check. No socket can open, and fetch
 * answers from SIM_API. Requests go to a pipe of their own, so stdout and
 * stderr hold only what a build log would show.
 */
const SIMULATED_NETWORK = `
  import { writeSync } from "node:fs";
  import { Socket } from "node:net";
  const { answers, production } = JSON.parse(process.env.SIM_API);
  const record = (request) => writeSync(3, JSON.stringify(request) + "\\n");
  Socket.prototype.connect = () => {
    record({ url: "a real socket" });
    throw new Error("SIM: no network");
  };
  // Keeps the length the check asked for, but does not make the test wait.
  const shortTimeout = AbortSignal.timeout.bind(AbortSignal, 50);
  let timeoutMs;
  AbortSignal.timeout = (ms) => ((timeoutMs = ms), shortTimeout());
  globalThis.fetch = async (url, options = {}) => {
    const { method = "GET", headers, credentials, redirect, signal } = options;
    record({
      url,
      method,
      headers: [...new Headers(headers).keys()],
      credentials,
      redirect,
      timeoutMs,
    });
    const path = Object.keys(answers).find((path) => url.endsWith(path));
    let { status = 200, body = "", fault } = answers[path];
    if (fault === "refused")
      throw new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED leak-marker " + url),
      });
    const waitForTimeout = () =>
      new Promise((_resolve, reject) => {
        setInterval(() => {}, 1000); // an open connection keeps Node running
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    if (fault === "silent") return waitForTimeout();
    // Following a redirect would reach an answer that looks right.
    if (status === 302 && redirect !== "manual")
      ({ status = 200, body } = production[path]);
    const response = new Response(body, { status });
    if (fault === "stalled body") response.json = waitForTimeout;
    return response;
  };
`;

describe("Passenger EAS connection check", () => {
  function checkConnection(
    environment: Record<string, string>,
    answers: ApiAnswers = PRODUCTION_API,
  ) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(SIMULATED_NETWORK)}`,
        resolve(appRoot, "scripts/check-build-connection.mjs"),
      ],
      {
        env: {
          NODE_ENV: "test",
          SIM_API: JSON.stringify({ answers, production: PRODUCTION_API }),
          ...environment,
        },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        timeout: 5_000,
      },
    );
    const requests = (result.output[3] ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ApiRequest);
    return { ...result, requests };
  }

  it.each(["configured-preview", "production"])(
    "fails the %s build when its API URL or callback is missing",
    (profile) => {
      const configuredEnvironment = {
        ...LEGAL_ENVIRONMENT,
        EAS_BUILD_PROFILE: profile,
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
      };
      const missingApi = checkConnection({
        ...configuredEnvironment,
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
          "drtspassenger://oauth/callback",
      });
      expect(missingApi.status).toBe(1);
      expect(missingApi.stderr).toContain("EXPO_PUBLIC_PASSENGER_API_BASE_URL");
      expect(missingApi.requests).toEqual([]);

      const missingCallback = checkConnection({
        ...configuredEnvironment,
        EXPO_PUBLIC_PASSENGER_API_BASE_URL: "https://passenger.example.invalid",
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: "  ",
      });
      expect(missingCallback.status).toBe(1);
      expect(missingCallback.stderr).toContain(
        "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
      );
      expect(missingCallback.requests).toEqual([]);

      expect(
        checkConnection({
          ...configuredEnvironment,
          EXPO_PUBLIC_PASSENGER_API_BASE_URL:
            "https://passenger.example.invalid",
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
            "drtspassenger://oauth/callback",
        }).status,
      ).toBe(0);
      expect(
        checkConnection({
          ...configuredEnvironment,
          EXPO_PUBLIC_PASSENGER_MODE: "demo",
        }).status,
      ).toBe(1);
    },
  );

  // Both sides implement the rule separately because the build check runs before
  // install. Every case goes through both, so they cannot drift apart unnoticed.
  const API_URL = "EXPO_PUBLIC_PASSENGER_API_BASE_URL";
  const CALLBACK_URI = "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI";
  const CALLBACK = "drtspassenger://oauth/callback";
  function checkBothSides(profile: string, apiBaseUrl: string) {
    return {
      build: checkConnection({
        ...LEGAL_ENVIRONMENT,
        EAS_BUILD_PROFILE: profile,
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        [API_URL]: apiBaseUrl,
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: CALLBACK,
      }),
      start: () =>
        readNativePassengerBootstrapConfig({
          mode: "configured",
          apiBaseUrl,
          callbackUri: CALLBACK,
        }),
    };
  }

  describe.each(["configured-preview", "production"])(
    "%s API URL rule",
    (profile) => {
      it.each([
        ["http", "http://leak-marker.example.invalid"],
        ["another scheme", "ftp://leak-marker.example.invalid"],
        ["no scheme", "leak-marker.example.invalid"],
        ["scheme-relative", "//leak-marker.example.invalid"],
        ["no slashes after the scheme", "https:leak-marker.example.invalid"],
        ["one slash after the scheme", "https:/leak-marker.example.invalid"],
        ["no host", "https:///leak-marker"],
        ["unparseable text", "leak-marker is not a url"],
        ["unparseable port", "https://leak-marker.example.invalid:99999"],
        ["unparseable host", "https://leak-marker%zz.example.invalid"],
        ["user and password", "https://user:pw@leak-marker.example.invalid"],
        ["user only", "https://user@leak-marker.example.invalid"],
        ["empty user", "https://@leak-marker.example.invalid"],
        ["query", "https://leak-marker.example.invalid/v1?key=value"],
        ["empty query", "https://leak-marker.example.invalid?"],
        ["fragment", "https://leak-marker.example.invalid/v1#part"],
        ["empty fragment", "https://leak-marker.example.invalid#"],
        ["backslash after the host", "https://leak-marker.example.invalid\\v1"],
        ["backslash in the path", "https://leak-marker.example.invalid/v1\\v2"],
        ["space inside", "https://leak-marker.example.invalid/a b"],
        ["line break inside", "https://leak-marker.example.\ninvalid"],
      ])(
        "rejects %s in the build check and at startup",
        (_name, apiBaseUrl) => {
          const { build, start } = checkBothSides(profile, apiBaseUrl);
          expect(build.status).toBe(1);
          expect(build.stderr).toContain(`${API_URL} must be an absolute`);
          expect(build.stdout + build.stderr).not.toContain("leak-marker");
          expect(build.requests).toEqual([]);
          expect(start).toThrow(/^passenger_connection_unconfigured$/);
        },
      );

      it.each([
        ["origin", "https://api.example.invalid"],
        ["trailing slash", "https://api.example.invalid/"],
        ["surrounding spaces", "  https://api.example.invalid/ \t"],
        ["port", "https://api.example.invalid:8443"],
        ["path", "https://api.example.invalid/passenger/v1/"],
        ["at sign in the path", "https://api.example.invalid/@passenger"],
        ["uppercase scheme", "HTTPS://api.example.invalid"],
        ["IPv6 host", "https://[2001:db8::1]:8443"],
      ])(
        "accepts %s in the build check and keeps it unchanged at startup",
        async (_name, apiBaseUrl) => {
          const { build, start } = checkBothSides(profile, apiBaseUrl);
          expect(build.stderr).toBe("");
          expect(build.status).toBe(0);
          expect(start()).toEqual({
            mode: "configured",
            baseUrl: apiBaseUrl.trim(),
            callbackUri: CALLBACK,
          });

          // The addresses that the App itself would call with this setting.
          let appUrl = "";
          await new PassengerNativeAuthClient({
            baseUrl: apiBaseUrl.trim(),
            fetchFn: async (url) => {
              appUrl = url;
              return { ok: true, status: 200, json: async () => ({}) };
            },
          }).getProviders();
          expect(appUrl.endsWith(PROVIDERS_PATH)).toBe(true);
          expect(build.requests.map(({ url }) => url)).toEqual(
            profile === "production"
              ? [appUrl.replace(PROVIDERS_PATH, HEALTH_PATH), appUrl]
              : [],
          );
        },
      );
    },
  );

  // The full list of cases runs through the build check and the API together in
  // tests/unit/pax-oidc-login-20261009/passenger-oauth.test.ts.
  describe.each(["configured-preview", "production"])(
    "%s login callback rule",
    (profile) => {
      function checkCallback(callbackUri: string) {
        return checkConnection({
          ...LEGAL_ENVIRONMENT,
          EAS_BUILD_PROFILE: profile,
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          [API_URL]: "https://api.example.invalid",
          [CALLBACK_URI]: callbackUri,
        });
      }

      it.each([
        ["the payment return", "drtspassenger://payment-methods/return"],
        [
          "a web callback",
          "https://leak-marker.example.invalid/auth/callback/google",
        ],
        ["another scheme", "leak-marker://auth/callback"],
        ["a query", "drtspassenger://auth/callback?leak-marker"],
      ])("rejects %s before any request", (_name, callbackUri) => {
        const build = checkCallback(callbackUri);
        expect(build.status).toBe(1);
        expect(build.stderr).toContain(
          `Error: Invalid Passenger App build configuration: ${CALLBACK_URI} `,
        );
        expect(build.stdout).toBe("");
        expect(build.stderr).not.toMatch(
          /leak-marker|example\.invalid|\w:\/\/(?:auth|payment)/,
        );
        expect(build.requests).toEqual([]);
      });

      it("accepts a login callback with spaces around it, as the App does", () => {
        const callbackUri = ` ${CALLBACK} \t`;
        const build = checkCallback(callbackUri);
        expect(build.stderr).toBe("");
        expect(build.status).toBe(0);
        expect(
          readNativePassengerBootstrapConfig({
            mode: "configured",
            apiBaseUrl: "https://api.example.invalid",
            callbackUri,
          }),
        ).toMatchObject({ callbackUri: CALLBACK });
      });
    },
  );

  describe("production API check", () => {
    function checkApi(
      answers: Partial<ApiAnswers>,
      profile = "production",
      mode = "configured",
    ) {
      return checkConnection(
        {
          ...LEGAL_ENVIRONMENT,
          EAS_BUILD_PROFILE: profile,
          EXPO_PUBLIC_PASSENGER_MODE: mode,
          [API_URL]: "https://leak-marker.example.invalid",
          [CALLBACK_URI]: CALLBACK,
        },
        { ...PRODUCTION_API, ...answers },
      );
    }
    function expectProblem(
      build: ReturnType<typeof checkConnection>,
      problem: string,
      requestedPaths: string[],
    ) {
      expect(build.status).toBe(1);
      expect(build.stdout).toBe("");
      expect(build.stderr).toContain(`Error: ${problem}`);
      expect(build.stderr).not.toMatch(
        /leak-marker|example\.invalid|https?:|drtspassenger/,
      );
      expect(build.requests.map(({ url }) => new URL(url).pathname)).toEqual(
        requestedPaths,
      );
    }
    function expectApiProblem(
      build: ReturnType<typeof checkConnection>,
      problem: string,
      requestedPaths: string[],
    ) {
      expectProblem(
        build,
        `${API_URL} failed the production API check: ${problem}`,
        requestedPaths,
      );
    }
    const healthBody = (body: unknown) => ({
      [HEALTH_PATH]: { body: JSON.stringify(body) },
    });
    const NOT_REPORTED = "/health does not report an environment;";
    const NOT_PRODUCTION =
      "/health reports an environment other than production.";

    it("reads both answers without credentials or redirects, with a time limit", () => {
      const build = checkApi({});
      expect(build.stderr).toBe("");
      expect(build.status).toBe(0);
      expect(build.requests).toEqual(
        [HEALTH_PATH, PROVIDERS_PATH].map((path) => ({
          url: `https://leak-marker.example.invalid${path}`,
          method: "GET",
          headers: [],
          credentials: "omit",
          redirect: "manual",
          timeoutMs: 30_000,
        })),
      );
    });

    it.each([
      ["development", { environment: "development" }, NOT_PRODUCTION],
      ["staging", { environment: "staging" }, NOT_PRODUCTION],
      ["another value", { environment: "leak-marker" }, NOT_PRODUCTION],
      ["a longer value", { environment: "production-like" }, NOT_PRODUCTION],
      ["a list", { environment: ["production"] }, NOT_PRODUCTION],
      ["unknown", { environment: "unknown" }, NOT_REPORTED],
      ["blank", { environment: "" }, NOT_REPORTED],
      ["null", { environment: null }, NOT_REPORTED],
      // What the API answered before /health had the field.
      [
        "only the map provider's",
        { status: "ok", map_provider: { environment: "production" } },
        NOT_REPORTED,
      ],
      ["no object", null, NOT_REPORTED],
    ])(
      "fails when the reported environment is %s",
      (_name, health, problem) => {
        const build = checkApi(healthBody(health));
        expectApiProblem(build, problem, [HEALTH_PATH]);
        expect(build.stderr).not.toMatch(/development|staging|production-like/);
      },
    );

    it.each([
      ["an empty list", { data: { providers: [] } }],
      ["no list", { data: {} }],
      ["text instead of a list", { data: { providers: "leak-marker" } }],
      ["no data", { error: "leak-marker" }],
      ["no object", null],
    ])("fails when the login providers are %s", (_name, body) => {
      expectApiProblem(
        checkApi({ [PROVIDERS_PATH]: { body: JSON.stringify(body) } }),
        `${PROVIDERS_PATH} lists no login provider.`,
        [HEALTH_PATH, PROVIDERS_PATH],
      );
    });

    // The API sends its field names in snake_case.
    function checkProviders(providers: string[], callbacks?: unknown) {
      return checkApi({
        [PROVIDERS_PATH]: {
          body: JSON.stringify({
            data: { providers, native_callback_uris: callbacks },
          }),
        },
      });
    }

    describe.each([
      [["google"]],
      [["facebook"]],
      [["line"]],
      [["email", "phone", "google"]],
    ])("with the login providers %j", (providers) => {
      it("passes when the API accepts the callback of the App", () => {
        const build = checkProviders(providers, [
          "drtspassenger://auth/callback",
          CALLBACK,
        ]);
        expect(build.stderr).toBe("");
        expect(build.status).toBe(0);
        expect(build.requests.map(({ url, method }) => [method, url])).toEqual(
          [HEALTH_PATH, PROVIDERS_PATH].map((path) => [
            "GET",
            `https://leak-marker.example.invalid${path}`,
          ]),
        );
      });

      it.each([
        ["no callback", []],
        ["only another callback", ["drtspassenger://auth/callback"]],
        ["only a longer callback", [`${CALLBACK}/leak-marker`]],
      ])("fails when the API accepts %s", (_name, callbacks) => {
        const build = checkProviders(providers, callbacks);
        expectProblem(build, `${CALLBACK_URI} is not accepted `, [
          HEALTH_PATH,
          PROVIDERS_PATH,
        ]);
        expect(build.stderr).toContain("OAUTH_REDIRECT_ALLOWLIST");
      });

      it.each([
        ["not reported", undefined],
        ["null", null],
        ["text", CALLBACK],
      ])("asks for a newer API when the callbacks are %s", (_name, value) => {
        expectApiProblem(
          checkProviders(providers, value),
          `${PROVIDERS_PATH} does not report the native login callbacks it accepts; deploy an API version that reports them first.`,
          [HEALTH_PATH, PROVIDERS_PATH],
        );
      });
    });

    it.each([[["email"]], [["phone"]], [["email", "phone"]]])(
      "needs no callback when the login providers are %j",
      (providers) => {
        for (const callbacks of [undefined, []]) {
          const build = checkProviders(providers, callbacks);
          expect(build.stderr).toBe("");
          expect(build.status).toBe(0);
        }
      },
    );

    describe.each([
      [HEALTH_PATH, [HEALTH_PATH]],
      [PROVIDERS_PATH, [HEALTH_PATH, PROVIDERS_PATH]],
    ] as const)("%s", (path, requestedPaths) => {
      const { body = "" } = PRODUCTION_API[path];
      it.each<[string, ApiAnswer, string]>([
        ["never answers", { fault: "silent" }, "timed out."],
        ["stops inside the body", { fault: "stalled body" }, "timed out."],
        ["is unreachable", { fault: "refused" }, "could not be reached."],
        ["redirects", { status: 302, body }, "returned HTTP 302 instead"],
        ["answers 201", { status: 201, body }, "returned HTTP 201 instead"],
        ["answers 401", { status: 401, body }, "returned HTTP 401 instead"],
        ["answers 503", { status: 503, body }, "returned HTTP 503 instead"],
        [
          "answers with a page",
          { body: "<p>leak-marker</p>" },
          "did not return JSON.",
        ],
        ["answers with nothing", { body: "" }, "did not return JSON."],
      ])("fails when it %s", (_name, answer, problem) => {
        expectApiProblem(checkApi({ [path]: answer }), `${path} ${problem}`, [
          ...requestedPaths,
        ]);
      });
    });

    // The iOS and Android simulator runs build with configured-preview.
    it.each([
      ["configured-preview", "configured"],
      ["preview", "demo"],
      ["preview-simulator", "demo"],
    ])("sends no request for the %s build", (profile, mode) => {
      for (const health of [
        { body: JSON.stringify({ environment: "development" }) },
        { fault: "refused" },
      ] satisfies ApiAnswer[]) {
        const build = checkApi({ [HEALTH_PATH]: health }, profile, mode);
        expect(build.stderr).toBe("");
        expect(build.status).toBe(0);
        expect(build.requests).toEqual([]);
      }
    });
  });

  // The build check and configuredLegalPolicy in app.config.ts each read these
  // settings, so every case below goes through both with the same environment.
  function checkLegalPolicy(
    profile: string,
    environment: Record<string, string>,
  ) {
    for (const [name, value] of Object.entries(environment))
      vi.stubEnv(name, value);
    return {
      build: checkConnection({
        ...environment,
        EAS_BUILD_PROFILE: profile,
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        [API_URL]: "https://api.example.invalid",
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: CALLBACK,
      }),
      policy: passengerAppConfig().extra?.passengerLegalPolicy,
    };
  }
  function expectLegalProblem(
    profile: string,
    build: ReturnType<typeof checkConnection>,
    problem: "Missing" | "Invalid",
    names: string[],
  ) {
    expect(build.status).toBe(profile === "production" ? 1 : 0);
    expect(build.stderr).toContain(
      `${problem} Passenger App legal policy configuration: ${names.join(", ")}`,
    );
    const output = build.stdout + build.stderr;
    expect(output.match(/(?:EXPO|NEXT)_PUBLIC_\w+/g)).toEqual(names);
    for (const value of ["leak-marker", ...Object.values(LEGAL_POLICY)])
      expect(output).not.toContain(value);
    expect(build.requests).toEqual([]);
  }
  /** Blank names before the chosen one, `value` in it and `later` after it. */
  function namedFrom(
    item: LegalItem,
    chosen: number,
    value: string,
    later: string,
  ) {
    return {
      ...LEGAL_ENVIRONMENT,
      ...Object.fromEntries(
        LEGAL_PREFIXES.map((prefix, index) => [
          prefix + item,
          index < chosen ? " \t" : index === chosen ? value : later,
        ]),
      ),
    };
  }
  const byName = <T extends LegalItem>(items: readonly T[]) =>
    items.flatMap((item) =>
      LEGAL_PREFIXES.map(
        (prefix, index) => [prefix + item, item, index] as const,
      ),
    );
  const policyKey = {
    TERMS_URL: "termsUrl",
    PRIVACY_URL: "privacyUrl",
    TERMS_VERSION: "termsVersion",
    PRIVACY_VERSION: "privacyVersion",
  } as const;

  describe.each(["configured-preview", "production"])(
    "%s terms and privacy settings",
    (profile) => {
      it("reports every missing setting by name", () => {
        const { build, policy } = checkLegalPolicy(profile, {});
        expectLegalProblem(
          profile,
          build,
          "Missing",
          LEGAL_ITEMS.map((item) => LEGAL_PREFIXES[0] + item),
        );
        expect(policy).toEqual({ configured: false });
      });

      it.each(LEGAL_ITEMS)("reports a missing or blank %s alone", (item) => {
        const name = LEGAL_PREFIXES[0] + item;
        const withoutItem = { ...LEGAL_ENVIRONMENT };
        delete withoutItem[name];
        const absent = checkLegalPolicy(profile, withoutItem);
        expectLegalProblem(profile, absent.build, "Missing", [name]);
        expect(absent.policy).toEqual({ configured: false });

        const blank = checkLegalPolicy(profile, namedFrom(item, 3, "", ""));
        expectLegalProblem(profile, blank.build, "Missing", [name]);
        expect(blank.policy).toEqual({ configured: false });
      });

      it.each([...byName(LEGAL_URLS), ...byName(LEGAL_VERSIONS)])(
        "uses %s once the names before it are blank",
        (_name, item, index) => {
          const value = item.endsWith("_URL")
            ? [
                "https://chosen.example.invalid/legal?lang=zh-TW#top",
                "HTTPS://chosen.example.invalid",
                "https://chosen.example.invalid:8443/條款",
              ][index]!
            : `chosen-${index}`;
          const { build, policy } = checkLegalPolicy(
            profile,
            namedFrom(item, index, `  ${value} `, "http://leak-marker.invalid"),
          );
          expect(build.stderr).toBe("");
          expect(build.status).toBe(0);
          expect(policy).toEqual({
            configured: true,
            termsUrl: LEGAL_POLICY.TERMS_URL,
            privacyUrl: LEGAL_POLICY.PRIVACY_URL,
            termsVersion: LEGAL_POLICY.TERMS_VERSION,
            privacyVersion: LEGAL_POLICY.PRIVACY_VERSION,
            [policyKey[item]]: value,
          });
        },
      );

      it.each(byName(LEGAL_URLS))(
        "does not fall back past an http %s",
        (name, item, index) => {
          const { build, policy } = checkLegalPolicy(
            profile,
            namedFrom(
              item,
              index,
              "http://leak-marker.example.invalid",
              LEGAL_POLICY[item],
            ),
          );
          expectLegalProblem(profile, build, "Invalid", [name]);
          expect(policy).toEqual({ configured: false });
        },
      );

      it.each([
        ["another scheme", "ftp://leak-marker.example.invalid/terms"],
        ["no scheme", "leak-marker.example.invalid/terms"],
        ["scheme-relative", "//leak-marker.example.invalid/terms"],
        ["no host", "https://"],
        ["unparseable text", "leak-marker is not a url"],
        ["unparseable port", "https://leak-marker.example.invalid:99999"],
        ["unparseable host", "https://leak-marker%zz.example.invalid"],
      ])("rejects a policy URL with %s", (_name, value) => {
        const names = LEGAL_URLS.map((item) => LEGAL_PREFIXES[0] + item);
        const { build, policy } = checkLegalPolicy(profile, {
          ...LEGAL_ENVIRONMENT,
          ...Object.fromEntries(names.map((name) => [name, value])),
        });
        expectLegalProblem(profile, build, "Invalid", names);
        expect(policy).toEqual({ configured: false });
      });

      // URL parsing repairs these, so app.config.ts takes them. The build check
      // is stricter because the app opens the text exactly as it was entered.
      it.each([
        ["no slashes after the scheme", "https:leak-marker.example.invalid"],
        ["one slash after the scheme", "https:/leak-marker.example.invalid"],
        ["three slashes", "https:///leak-marker.example.invalid"],
        ["a user", "https://user@leak-marker.example.invalid"],
        ["a space", "https://leak-marker.example.invalid/a b"],
        ["a line break", "https://leak-marker.example.\ninvalid"],
      ])("rejects a policy URL written with %s", (_name, value) => {
        const name = `${LEGAL_PREFIXES[0]}TERMS_URL`;
        const { build } = checkLegalPolicy(profile, {
          ...LEGAL_ENVIRONMENT,
          [name]: value,
        });
        expectLegalProblem(profile, build, "Invalid", [name]);
      });

      it("reports missing and invalid settings together", () => {
        const { build } = checkLegalPolicy(profile, {
          NEXT_PUBLIC_TERMS_URL: "http://leak-marker.example.invalid",
          EXPO_PUBLIC_PRIVACY_URL: LEGAL_POLICY.PRIVACY_URL,
          EXPO_PUBLIC_PASSENGER_TERMS_VERSION: LEGAL_POLICY.TERMS_VERSION,
        });
        expect(build.status).toBe(profile === "production" ? 1 : 0);
        expect(build.stderr).toMatch(
          /Missing .*: EXPO_PUBLIC_PASSENGER_PRIVACY_VERSION\. Invalid .*: NEXT_PUBLIC_TERMS_URL must/,
        );
        expect(build.stderr).not.toContain("leak-marker");
      });
    },
  );

  it.each(["preview", "preview-simulator"])(
    "keeps the %s demo build independent of the API, callback and policy",
    (profile) => {
      const build = checkConnection({
        EAS_BUILD_PROFILE: profile,
        EXPO_PUBLIC_PASSENGER_MODE: "demo",
      });
      expect(build.stderr).toBe("");
      expect(build.status).toBe(0);
      expect(build.requests).toEqual([]);
    },
  );
});

describe("Passenger secure storage permission text", () => {
  // Runs the installed expo-secure-store plugin; introspection writes no files.
  async function generated(entry: NonNullable<ExpoConfig["plugins"]>[number]) {
    const registered = withStaticPlugin(passengerAppConfig(), {
      plugin: entry as string | [string, unknown],
      projectRoot: appRoot,
    });
    const compiled = await compileModsAsync(registered, {
      projectRoot: appRoot,
      introspect: true,
    });
    if (!compiled._internal) throw new Error("introspection gave no result");
    const { ios, android } = compiled._internal.modResults;
    return {
      infoPlist: ios.infoPlist as Record<string, unknown>,
      application: android.manifest.manifest.application[0].$ as Record<
        string,
        string
      >,
    };
  }
  const FACE_ID = "NSFaceIDUsageDescription";
  const androidBackupRules = {
    "android:fullBackupContent": "@xml/secure_store_backup_rules",
    "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
  };

  it("omits the Face ID text that the plugin adds by default", async () => {
    const byDefault = await generated("expo-secure-store");
    const { [FACE_ID]: faceIdText, ...otherSettings } = byDefault.infoPlist;
    expect(faceIdText).toMatch(/Face ID/);
    expect(byDefault.application).toMatchObject(androidBackupRules);

    const entry = passengerAppConfig().plugins?.find(
      (candidate) => [candidate].flat()[0] === "expo-secure-store",
    );
    if (!entry) throw new Error("expo-secure-store is not configured");
    const product = await generated(entry);
    expect(product.infoPlist).not.toHaveProperty(FACE_ID);
    expect(product.infoPlist).toEqual(otherSettings);
    expect(product.application).toEqual(byDefault.application);
  });
});

describe("GREEN-only native passenger build config and actual Firebase mod registration", () => {
  it("keeps ordinary no-file configuration valid and preserves identifiers, plugins and existing platform mods", () => {
    const config = passengerAppConfig();
    originalIdentity(config);
    expect(notificationMetadata(config)).toEqual({
      iosConfigured: false,
      androidConfigured: false,
    });
    expect(config.extra?.passengerNativeMaps).toEqual({
      androidApiKeyConfigured: false,
    });
    expect(config.ios?.googleServicesFile).toBeUndefined();
    expect(config.android?.googleServicesFile).toBeUndefined();
    expect(config.ios?.entitlements).toBeUndefined();
    expect(config.ios?.infoPlist).toBeUndefined();
    expect(config.android?.config).toBeUndefined();
    expect(external.statCalls).toEqual([]);
    const iosExisting = vi.fn((value: ExportedConfigWithProps) => value);
    const androidExisting = vi.fn((value: ExportedConfigWithProps) => value);
    const input: ExportedConfig = {
      ...config,
      mods: {
        ios: { infoPlist: iosExisting },
        android: { strings: androidExisting },
      },
    };
    const registered = register(input);
    expect(keys(registered, "ios")).toEqual(["infoPlist"]);
    expect(keys(registered, "android")).toEqual(["strings"]);
    expect(registered.mods?.ios?.infoPlist).toBe(iosExisting);
    expect(registered.mods?.android?.strings).toBe(androidExisting);
    expect(iosExisting).not.toHaveBeenCalled();
    expect(androidExisting).not.toHaveBeenCalled();
  });

  it("configures only iOS official init and plist mods, with APS environment and no Android or GPS configuration", () => {
    external.regularFiles.add(IOS_FILE);
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_IOS_FILE", `  ${IOS_FILE}  `);
    const config = passengerAppConfig();
    originalIdentity(config);
    expect(notificationMetadata(config)).toEqual({
      iosConfigured: true,
      androidConfigured: false,
    });
    expect(config.ios?.googleServicesFile).toBe(IOS_FILE);
    expect(config.ios?.entitlements).toEqual({
      "aps-environment": "development",
    });
    expect(config.ios?.infoPlist).toEqual({
      UIBackgroundModes: ["remote-notification"],
    });
    expect(config.ios?.config).toBeUndefined();
    expect(config.android?.googleServicesFile).toBeUndefined();
    expect(config.android?.permissions).toBeUndefined();
    expect(external.statCalls).toEqual([IOS_FILE]);
    const androidExisting = vi.fn((value: ExportedConfigWithProps) => value);
    const registered = register({
      ...config,
      mods: { android: { strings: androidExisting } },
    } as ExportedConfig);
    expect(keys(registered, "ios")).toEqual(["dangerous", "xcodeproj"]);
    expect(keys(registered, "android")).toEqual(["strings"]);
    expect(registered.mods?.android?.strings).toBe(androidExisting);
    expectRegistered(registered, "ios");
    expect(androidExisting).not.toHaveBeenCalled();
    vi.stubEnv("PASSENGER_IOS_APS_ENVIRONMENT", " production ");
    expect(passengerAppConfig().ios?.entitlements).toEqual({
      "aps-environment": "production",
    });
  });

  it("configures only Android official Google and messaging mods and forwards the trimmed existing Maps key", () => {
    external.regularFiles.add(ANDROID_FILE);
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_ANDROID_FILE", ` ${ANDROID_FILE} `);
    vi.stubEnv("GOOGLE_MAPS_ANDROID_KEY", " sim-android-map-key ");
    const config = passengerAppConfig();
    originalIdentity(config);
    expect(notificationMetadata(config)).toEqual({
      iosConfigured: false,
      androidConfigured: true,
    });
    expect(config.android?.googleServicesFile).toBe(ANDROID_FILE);
    expect(config.android?.config?.googleMaps?.apiKey).toBe(
      "sim-android-map-key",
    );
    expect(config.extra?.passengerNativeMaps).toEqual({
      androidApiKeyConfigured: true,
    });
    expect(config.ios?.googleServicesFile).toBeUndefined();
    expect(config.ios?.entitlements).toBeUndefined();
    expect(config.ios?.infoPlist).toBeUndefined();
    expect(external.statCalls).toEqual([ANDROID_FILE]);
    const iosExisting = vi.fn((value: ExportedConfigWithProps) => value);
    const registered = register({
      ...config,
      mods: { ios: { infoPlist: iosExisting } },
    } as ExportedConfig);
    expect(keys(registered, "ios")).toEqual(["infoPlist"]);
    expect(keys(registered, "android")).toEqual([
      "appBuildGradle",
      "dangerous",
      "manifest",
      "projectBuildGradle",
    ]);
    expect(registered.mods?.ios?.infoPlist).toBe(iosExisting);
    expectRegistered(registered, "android");
    expect(iosExisting).not.toHaveBeenCalled();
  });

  it("keeps missing, inaccessible, directory and blank inputs unavailable instead of advertising configured SDKs", () => {
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_ANDROID_FILE", ANDROID_FILE);
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_IOS_FILE", IOS_FILE);
    vi.stubEnv("GOOGLE_MAPS_ANDROID_KEY", "   ");
    for (const directory of [false, true]) {
      if (directory) {
        external.directories.add(ANDROID_FILE);
        external.directories.add(IOS_FILE);
      }
      const config = passengerAppConfig();
      expect(notificationMetadata(config)).toEqual({
        iosConfigured: false,
        androidConfigured: false,
      });
      expect(config.android?.googleServicesFile).toBeUndefined();
      expect(config.ios?.googleServicesFile).toBeUndefined();
      expect(config.android?.config).toBeUndefined();
      expect(config.extra?.passengerNativeMaps).toEqual({
        androidApiKeyConfigured: false,
      });
      const registered = register(config);
      expect(keys(registered, "ios")).toEqual([]);
      expect(keys(registered, "android")).toEqual([]);
    }
    external.statCalls.length = 0;
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_ANDROID_FILE", "   ");
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_IOS_FILE", "");
    expect(notificationMetadata(passengerAppConfig())).toEqual({
      iosConfigured: false,
      androidConfigured: false,
    });
    expect(external.statCalls).toEqual([]);
  });

  it("composes both platforms from app-relative paths and forwards only an explicitly provided public consent version", () => {
    const androidRelative = "./sim-build/google-services.json";
    const iosRelative = "./sim-build/GoogleService-Info.plist";
    external.regularFiles.add(resolve(appRoot, androidRelative));
    external.regularFiles.add(resolve(appRoot, iosRelative));
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_ANDROID_FILE", androidRelative);
    vi.stubEnv("PASSENGER_GOOGLE_SERVICES_IOS_FILE", iosRelative);
    const config = passengerAppConfig();
    expect(notificationMetadata(config)).toEqual({
      iosConfigured: true,
      androidConfigured: true,
    });
    expect(config.android?.googleServicesFile).toBe(androidRelative);
    expect(config.ios?.googleServicesFile).toBe(iosRelative);
    expect(external.statCalls).toEqual([
      resolve(appRoot, androidRelative),
      resolve(appRoot, iosRelative),
    ]);
    const registered = register(config);
    expect(keys(registered, "ios")).toEqual(["dangerous", "xcodeproj"]);
    expect(keys(registered, "android")).toEqual([
      "appBuildGradle",
      "dangerous",
      "manifest",
      "projectBuildGradle",
    ]);
    expectRegistered(registered, "ios");
    expectRegistered(registered, "android");
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "configured");
    vi.stubEnv(
      "EXPO_PUBLIC_PASSENGER_API_BASE_URL",
      " https://sim-config.example.invalid ",
    );
    vi.stubEnv(
      "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
      " drtspassenger://auth/callback ",
    );
    vi.stubEnv(
      "EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION",
      " sim-consent-v1 ",
    );
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: "https://sim-config.example.invalid",
      callbackUri: "drtspassenger://auth/callback",
      notificationConsentVersion: "sim-consent-v1",
    });
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION", "   ");
    expect(readNativePassengerBootstrapConfig()).toEqual({
      mode: "configured",
      baseUrl: "https://sim-config.example.invalid",
      callbackUri: "drtspassenger://auth/callback",
    });
    expect(
      readNativePassengerBootstrapConfig({
        mode: "demo",
        apiBaseUrl: undefined,
        callbackUri: undefined,
      }),
    ).toEqual({ mode: "demo" });
  });
});
