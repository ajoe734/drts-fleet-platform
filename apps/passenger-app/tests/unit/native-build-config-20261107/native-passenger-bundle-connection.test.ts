import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Offline verification of Expo's production bundle transform on `apps/passenger-app/lib/config.ts`:
 * - Uses the installed `@expo/metro-config` transform worker resolved from `apps/passenger-app/metro.config.js`
 *   in an isolated Node child process with minimal synthetic `EXPO_PUBLIC_*` environment variables.
 * - Strips all injected `process.env` keys after transformation, evaluates the Metro `__d(...)` module
 *   in a frozen empty-env VM sandbox, and calls `readNativePassengerBootstrapConfig()` with zero arguments.
 *
 * Explicit boundary (retained by parent task PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123):
 * - Does NOT prove live EAS production environment variables, signed IPA/AAB release artifacts,
 *   Hermes bytecode in a signed build, live production API gateway/OAuth provider availability,
 *   or real-device Google login / ECPay Stage payment return.
 */

type PlatformTarget = "ios" | "android";

type TransformReadbackOutcome =
  | {
      status: "ok";
      config: {
        mode: "demo" | "configured";
        baseUrl?: string;
        callbackUri?: string;
        notificationConsentVersion?: string;
      };
    }
  | {
      status: "error";
      errorName: string;
      errorMessage: string;
    };

interface IsolatedTransformResult {
  outcome: TransformReadbackOutcome;
  dependencyCount: number;
  hasExpoPublicProcessEnvRef: boolean;
  transformerPathMatchesExpo: boolean;
  babelTransformerPathMatchesExpo: boolean;
}

interface TransformReadbackOptions {
  platform: PlatformTarget;
  minify: boolean;
  preserveEnvVars?: boolean;
  publicEnv: Record<string, string>;
}

const appRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

const ISOLATED_TRANSFORM_RUNNER = `
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const [targetAppRoot, platform, preserveEnvVarsFlag, minifyFlag] = process.argv.slice(1);
const appRequire = createRequire(path.join(targetAppRoot, "package.json"));
const metroConfig = appRequire("./metro.config.js");
const transformWorker = appRequire(metroConfig.transformerPath);
const sourceBuffer = fs.readFileSync(path.join(targetAppRoot, "lib/config.ts"));

(async () => {
  const result = await transformWorker.transform(
    metroConfig.transformer,
    targetAppRoot,
    "lib/config.ts",
    sourceBuffer,
    {
      dev: false,
      hot: false,
      minify: minifyFlag === "true",
      platform,
      type: "module",
      unstable_transformProfile: "hermes-stable",
      experimentalImportSupport: false,
      customTransformOptions: {
        engine: "hermes",
        ...(preserveEnvVarsFlag === "true" ? { preserveEnvVars: "true" } : {}),
      },
    }
  );
  const code = result.output?.[0]?.data?.code;
  if (typeof code !== "string" || code.length === 0) {
    throw new Error("expected transformed JS output from Expo transform worker");
  }

  // Strip all injected environment variables before evaluating the transformed bundle.
  for (const key of Object.keys(process.env)) {
    delete process.env[key];
  }

  let factory = null;
  const sandboxGlobal = {
    process: Object.freeze({ env: Object.freeze({}) }),
    URL,
  };
  const context = vm.createContext({
    ...sandboxGlobal,
    __d(fn) {
      factory = fn;
    },
  });
  vm.runInContext(code, context, { filename: "lib/config.transformed.js" });
  if (typeof factory !== "function") {
    throw new Error("expected Metro __d module factory");
  }

  const mod = { exports: {} };
  const forbiddenRequire = (id) => {
    throw new Error("unexpected runtime require: " + String(id));
  };
  factory(
    sandboxGlobal,
    forbiddenRequire,
    forbiddenRequire,
    forbiddenRequire,
    mod,
    mod.exports,
    []
  );

  let outcome;
  try {
    const config = mod.exports.readNativePassengerBootstrapConfig();
    outcome = { status: "ok", config };
  } catch (err) {
    const errorName =
      err && typeof err === "object" && "name" in err
        ? String(err.name)
        : typeof err;
    const errorMessage =
      err && typeof err === "object" && "message" in err
        ? String(err.message)
        : String(err);
    outcome = { status: "error", errorName, errorMessage };
  }

  process.stdout.write(
    JSON.stringify({
      outcome,
      dependencyCount: result.dependencies.length,
      hasExpoPublicProcessEnvRef: /process\\.env\\.EXPO_PUBLIC_/.test(code),
      transformerPathMatchesExpo:
        typeof metroConfig.transformerPath === "string" &&
        metroConfig.transformerPath.includes("@expo/metro-config"),
      babelTransformerPathMatchesExpo:
        typeof metroConfig.transformer?.babelTransformerPath === "string" &&
        metroConfig.transformer.babelTransformerPath.includes("@expo/metro-config"),
    })
  );
})().catch((err) => {
  const message =
    err && typeof err === "object" && "stack" in err
      ? String(err.stack)
      : String(err);
  process.stderr.write(message);
  process.exit(1);
});
`;

function transformAndReadBackInIsolatedProcess({
  platform,
  minify,
  preserveEnvVars = false,
  publicEnv,
}: TransformReadbackOptions): IsolatedTransformResult {
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      ISOLATED_TRANSFORM_RUNNER,
      appRoot,
      platform,
      preserveEnvVars ? "true" : "false",
      minify ? "true" : "false",
    ],
    {
      cwd: appRoot,
      env: {
        NODE_ENV: "production",
        BABEL_ENV: "production",
        ...publicEnv,
      },
      encoding: "utf8",
      timeout: 20_000,
    },
  );

  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
  expect(child.stderr).toBe("");

  const parsed = JSON.parse(child.stdout) as IsolatedTransformResult;
  expect(parsed.transformerPathMatchesExpo).toBe(true);
  expect(parsed.babelTransformerPathMatchesExpo).toBe(true);
  expect(parsed.dependencyCount).toBe(0);
  return parsed;
}

beforeEach(() => {
  vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "demo");
  vi.stubEnv(
    "EXPO_PUBLIC_PASSENGER_API_BASE_URL",
    "https://host-poison.example.invalid",
  );
  vi.stubEnv(
    "EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
    "drtspassenger://oauth/host-poison",
  );
  vi.stubEnv(
    "EXPO_PUBLIC_PASSENGER_NOTIFICATION_CONSENT_VERSION",
    "host-poison-v0",
  );
  vi.stubEnv(
    "NEXT_PUBLIC_TERMS_URL",
    "https://host-poison.example.invalid/terms",
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Native Passenger Expo production transform config readback", () => {
  it("reads back two distinct synthetic configured origin and callback pairs across isolated rounds without cache or host-env contamination", () => {
    const round1 = transformAndReadBackInIsolatedProcess({
      platform: "ios",
      minify: false,
      publicEnv: {
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        EXPO_PUBLIC_PASSENGER_API_BASE_URL:
          "  https://synth-alpha.example.invalid  ",
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
          "  drtspassenger://oauth/callback-alpha  ",
      },
    });
    expect(round1.hasExpoPublicProcessEnvRef).toBe(false);
    expect(round1.outcome).toEqual({
      status: "ok",
      config: {
        mode: "configured",
        baseUrl: "https://synth-alpha.example.invalid",
        callbackUri: "drtspassenger://oauth/callback-alpha",
      },
    });

    const round2 = transformAndReadBackInIsolatedProcess({
      platform: "android",
      minify: true,
      publicEnv: {
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        EXPO_PUBLIC_PASSENGER_API_BASE_URL:
          "https://synth-beta.example.invalid",
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
          "drtspassenger://oauth/callback-beta",
      },
    });
    expect(round2.hasExpoPublicProcessEnvRef).toBe(false);
    expect(round2.outcome).toEqual({
      status: "ok",
      config: {
        mode: "configured",
        baseUrl: "https://synth-beta.example.invalid",
        callbackUri: "drtspassenger://oauth/callback-beta",
      },
    });

    if (round1.outcome.status !== "ok" || round2.outcome.status !== "ok") {
      throw new Error("expected configured readback in both rounds");
    }
    expect(round1.outcome.config.baseUrl).not.toBe(
      round2.outcome.config.baseUrl,
    );
    expect(round1.outcome.config.callbackUri).not.toBe(
      round2.outcome.config.callbackUri,
    );
    expect(JSON.stringify(round1.outcome.config)).not.toContain("host-poison");
    expect(JSON.stringify(round2.outcome.config)).not.toContain("host-poison");
  }, 60_000);

  it("fails closed on missing and blank public connection values without falling back to demo or host environment", () => {
    const cases: Array<{
      name: string;
      publicEnv: Record<string, string>;
      expectedMessage: string;
    }> = [
      {
        name: "missing mode",
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_API_BASE_URL:
            "https://synth-missing-mode.example.invalid",
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
            "drtspassenger://oauth/missing-mode",
        },
        expectedMessage: "passenger_mode_unconfigured",
      },
      {
        name: "missing apiBaseUrl",
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
            "drtspassenger://oauth/missing-api",
        },
        expectedMessage: "passenger_connection_unconfigured",
      },
      {
        name: "blank apiBaseUrl",
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL: "   ",
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
            "drtspassenger://oauth/blank-api",
        },
        expectedMessage: "passenger_connection_unconfigured",
      },
      {
        name: "missing callbackUri",
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL:
            "https://synth-missing-callback.example.invalid",
        },
        expectedMessage: "passenger_connection_unconfigured",
      },
      {
        name: "blank callbackUri",
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL:
            "https://synth-blank-callback.example.invalid",
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: "  \t  ",
        },
        expectedMessage: "passenger_connection_unconfigured",
      },
    ];

    for (const testCase of cases) {
      const result = transformAndReadBackInIsolatedProcess({
        platform: "ios",
        minify: false,
        publicEnv: testCase.publicEnv,
      });
      expect(result.hasExpoPublicProcessEnvRef, testCase.name).toBe(false);
      expect(result.outcome, testCase.name).toEqual({
        status: "error",
        errorName: "Error",
        errorMessage: testCase.expectedMessage,
      });
    }
  }, 60_000);

  it.each([
    ["http", "http://synth-http.example.invalid"],
    ["no scheme", "synth-no-scheme.example.invalid"],
    ["unparseable port", "https://synth-port.example.invalid:99999"],
    ["credentials", "https://user:pw@synth-credentials.example.invalid"],
    ["query", "https://synth-query.example.invalid?key=value"],
    ["fragment", "https://synth-fragment.example.invalid#part"],
  ])(
    "rejects a bundled API URL with %s instead of connecting or falling back to demo",
    (_name, apiBaseUrl) => {
      const result = transformAndReadBackInIsolatedProcess({
        platform: "android",
        minify: true,
        publicEnv: {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL: apiBaseUrl,
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
            "drtspassenger://oauth/rejected-api",
        },
      });
      expect(result.hasExpoPublicProcessEnvRef).toBe(false);
      expect(result.outcome).toEqual({
        status: "error",
        errorName: "Error",
        errorMessage: "passenger_connection_unconfigured",
      });
    },
    60_000,
  );

  it("preserves explicit demo mode control without leaking configured host endpoints", () => {
    vi.stubEnv("EXPO_PUBLIC_PASSENGER_MODE", "configured");
    const result = transformAndReadBackInIsolatedProcess({
      platform: "ios",
      minify: false,
      publicEnv: {
        EXPO_PUBLIC_PASSENGER_MODE: "demo",
      },
    });
    expect(result.hasExpoPublicProcessEnvRef).toBe(false);
    expect(result.outcome).toEqual({
      status: "ok",
      config: { mode: "demo" },
    });
  }, 60_000);

  it("catches un-inlined public environment variables when Expo env inlining is disabled", () => {
    const result = transformAndReadBackInIsolatedProcess({
      platform: "ios",
      minify: false,
      preserveEnvVars: true,
      publicEnv: {
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        EXPO_PUBLIC_PASSENGER_API_BASE_URL:
          "https://synth-disabled.example.invalid",
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
          "drtspassenger://oauth/disabled",
      },
    });
    expect(result.hasExpoPublicProcessEnvRef).toBe(true);
    expect(result.outcome).toEqual({
      status: "error",
      errorName: "Error",
      errorMessage: "passenger_mode_unconfigured",
    });
  }, 60_000);
});
