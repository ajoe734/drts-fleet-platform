import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface ExpectedConnectionRecord {
  schemaVersion: number;
  buildProfile: string;
  mode: "demo" | "configured";
  apiBaseUrlSha256: string | null;
  callbackUriSha256: string | null;
}

interface ConnectionReadbackReceipt {
  schemaVersion: number;
  parentTaskId: string;
  status: "verified" | "mismatch" | "invalid" | "unknown";
  verified: boolean;
  acceptanceGapRetained: boolean;
  reason: string | null;
  binding: {
    platform: string | null;
    buildProfile: string | null;
    gitCommitHash: string | null;
    artifactBytes: number | null;
    artifactSha256: string | null;
  };
  bundle: {
    archiveFormat: string | null;
    entryPath: string | null;
    bundleFormat: string | null;
    hermesBytecodeVersion: number | null;
    bundleBytes: number | null;
    bundleSha256: string | null;
  };
  checks: {
    artifactDownloaded: boolean;
    configReaderLocated: boolean | null;
    uninlinedEnvAbsent: boolean | null;
    effectiveConfigValid: boolean | null;
    modeMatches: boolean | null;
    apiBaseUrlMatches: boolean | null;
    oauthCallbackUriMatches: boolean | null;
    nativeIntentChecked: boolean;
    nativeIntentCallbackMatches: boolean | null;
  };
}

interface CheckerModule {
  PARENT_TASK_ID: string;
  captureExpectedConnection(opts: {
    profile: string;
    env?: Record<string, string | undefined>;
    outputPath?: string;
  }): ExpectedConnectionRecord;
  verifyBundledConnectionArtifact(opts: {
    artifactPath: string;
    platform: "ios" | "android";
    profile: string;
    expected?: ExpectedConnectionRecord | null;
    gitCommitHash?: string | null;
    artifactDownloaded?: boolean;
    expectedArtifactSha256?: string | null;
    expectedArtifactBytes?: number | null;
  }): ConnectionReadbackReceipt;
  updateBuildReceiptWithConnectionReadback(opts: {
    receiptPath: string;
    artifactPath: string;
    platform: "ios" | "android";
    profile: string;
    expectedFilePath?: string | null;
    artifactDownloaded?: boolean;
  }): ConnectionReadbackReceipt;
}

const appRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const repoRoot = path.resolve(appRoot, "../..");
const checkerScriptPath = path.join(
  appRoot,
  "scripts/check-bundled-connection.mjs",
);
const workflowPath = path.join(
  repoRoot,
  ".github/workflows/build-passenger-native.yml",
);
const hermescPath = path.join(
  appRoot,
  "node_modules/react-native/sdks/hermesc/linux64-bin/hermesc",
);

const SYNTH_API_URL = "https://synth-prod-leak-marker.example.invalid";
const SYNTH_OTHER_API_URL = "https://synth-other-leak-marker.example.invalid";
const SYNTH_CALLBACK_URI = "drtspassenger://oauth/callback";
const SYNTH_OTHER_CALLBACK_URI = "drtspassenger://auth/callback";
const COMMIT_SHA = "5aa3009506ccc9191984a34dd0aea4b3f2de5449";

function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ArchiveEntry {
  name: string;
  data: Buffer;
  method?: "store" | "deflate";
}

function buildZip(entries: ArchiveEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method === "store" ? 0 : 8;
    const compressed =
      method === 0 ? entry.data : deflateRawSync(entry.data);
    const entryCrc = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(entryCrc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(entryCrc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildTarGz(entries: ArchiveEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(
      entry.data.length.toString(8).padStart(11, "0") + "\0",
      124,
      12,
      "ascii",
    );
    header.write("00000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += header[i]!;
    }
    header.write(
      sum.toString(8).padStart(6, "0") + "\0 ",
      148,
      8,
      "ascii",
    );
    blocks.push(header);
    if (entry.data.length > 0) {
      blocks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const ISOLATED_METRO_TRANSFORM = `
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const [targetAppRoot, relFile, platform, minifyFlag, preserveEnvFlag] = process.argv.slice(1);
const appRequire = createRequire(path.join(targetAppRoot, "package.json"));
const metroConfig = appRequire("./metro.config.js");
const transformWorker = appRequire(metroConfig.transformerPath);
const sourceBuffer = fs.readFileSync(path.join(targetAppRoot, relFile));

(async () => {
  const result = await transformWorker.transform(
    metroConfig.transformer,
    targetAppRoot,
    relFile,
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
        ...(preserveEnvFlag === "true" ? { preserveEnvVars: "true" } : {}),
      },
    }
  );
  const code = result.output?.[0]?.data?.code;
  if (typeof code !== "string" || code.length === 0) {
    throw new Error("missing transformed code");
  }
  process.stdout.write(code);
})().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err));
  process.exit(1);
});
`;

const transformCache = new Map<string, string>();
let tmpDir = "";
let checker: CheckerModule;
let fixtureCounter = 0;

function transformModule(
  relFile: string,
  platform: "ios" | "android",
  publicEnv: Record<string, string>,
  opts: { minify?: boolean; preserveEnvVars?: boolean } = {},
): string {
  const minify = opts.minify ?? true;
  const preserveEnvVars = opts.preserveEnvVars ?? false;
  const cacheKey = JSON.stringify({
    relFile,
    platform,
    minify,
    preserveEnvVars,
    publicEnv,
  });
  const cached = transformCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const child = spawnSync(
    process.execPath,
    [
      "-e",
      ISOLATED_METRO_TRANSFORM,
      appRoot,
      relFile,
      platform,
      minify ? "true" : "false",
      preserveEnvVars ? "true" : "false",
    ],
    {
      cwd: appRoot,
      env: {
        NODE_ENV: "production",
        BABEL_ENV: "production",
        ...publicEnv,
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toBe("");
  transformCache.set(cacheKey, child.stdout);
  return child.stdout;
}

function compileHermes(jsSource: string): Buffer {
  fixtureCounter += 1;
  const jsFile = path.join(tmpDir, `bundle-${fixtureCounter}.js`);
  const hbcFile = path.join(tmpDir, `bundle-${fixtureCounter}.hbc`);
  writeFileSync(jsFile, jsSource, "utf8");
  const result = spawnSync(
    hermescPath,
    ["-O", "-emit-binary", "-out", hbcFile, jsFile],
    { encoding: "utf8", timeout: 30_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(hbcFile);
}

function writeArtifact(ext: string, buffer: Buffer): string {
  fixtureCounter += 1;
  const filePath = path.join(tmpDir, `artifact-${fixtureCounter}${ext}`);
  writeFileSync(filePath, buffer);
  return filePath;
}

function makeExpected(
  profile: string,
  env: Record<string, string>,
): ExpectedConnectionRecord {
  return checker.captureExpectedConnection({ profile, env });
}

function runCli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [checkerScriptPath, ...args], {
    env: { NODE_ENV: "test", ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

function assertNoSensitiveLeaks(text: string) {
  expect(text).not.toContain("leak-marker");
  expect(text).not.toContain("example.invalid");
  expect(text).not.toContain(SYNTH_API_URL);
  expect(text).not.toContain(SYNTH_OTHER_API_URL);
  expect(text).not.toContain(SYNTH_CALLBACK_URI);
  expect(text).not.toContain(SYNTH_OTHER_CALLBACK_URI);
  expect(text).not.toContain("readNativePassengerBootstrapConfig");
  expect(text).not.toContain("EXPO_PUBLIC_PASSENGER_API_BASE_URL");
}

function buildStandardHermesSource(
  platform: "ios" | "android",
  publicEnv: Record<string, string>,
  opts: {
    minify?: boolean;
    preserveEnvVars?: boolean;
    intentEnv?: Record<string, string>;
    prefix?: string;
    includeDemo?: boolean;
  } = {},
): string {
  const parts: string[] = [];
  if (opts.prefix) parts.push(opts.prefix);
  if (opts.includeDemo) {
    parts.push(
      transformModule("lib/demo/native-passenger-demo.ts", platform, {
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
      }),
    );
  }
  parts.push(transformModule("lib/config.ts", platform, publicEnv, opts));
  parts.push(
    transformModule(
      "app/+native-intent.ts",
      platform,
      opts.intentEnv ?? publicEnv,
      opts,
    ),
  );
  return parts.join("\n");
}

beforeAll(async () => {
  expect(existsSync(hermescPath)).toBe(true);
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "pax-artifact-check-"));
  checker = (await import(
    pathToFileURL(checkerScriptPath).href
  )) as CheckerModule;
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("Passenger native artifact bundled connection readback", () => {
  it("reproduces the hash-only blind spot where matching and Build-5-like missing-config IPAs both hash as valid ZIPs", () => {
    const expected = makeExpected("production", {
      EXPO_PUBLIC_PASSENGER_MODE: "configured",
      EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
      EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
    });

    const matchingHbc = compileHermes(
      buildStandardHermesSource(
        "ios",
        {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
        },
        { includeDemo: true },
      ),
    );
    const missingEnvHbc = compileHermes(
      buildStandardHermesSource(
        "ios",
        {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
        },
        { includeDemo: true },
      ),
    );

    const matchingIpa = buildZip([
      { name: "Payload/app.app/main.jsbundle", data: matchingHbc },
    ]);
    const missingIpa = buildZip([
      { name: "Payload/app.app/main.jsbundle", data: missingEnvHbc },
    ]);

    // Hash-only check (504b magic + SHA-256) succeeds identically on both archives.
    expect(matchingIpa.subarray(0, 2).toString("hex")).toBe("504b");
    expect(missingIpa.subarray(0, 2).toString("hex")).toBe("504b");
    expect(sha256(matchingIpa)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256(missingIpa)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256(matchingIpa)).not.toBe(sha256(missingIpa));

    const okResult = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(".ipa", matchingIpa),
      platform: "ios",
      profile: "production",
      expected,
      gitCommitHash: COMMIT_SHA,
    });
    expect(okResult.status).toBe("verified");
    expect(okResult.verified).toBe(true);
    expect(okResult.acceptanceGapRetained).toBe(false);

    const badResult = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(".ipa", missingIpa),
      platform: "ios",
      profile: "production",
      expected,
      gitCommitHash: COMMIT_SHA,
    });
    expect(badResult.status).toBe("invalid");
    expect(badResult.verified).toBe(false);
    expect(badResult.acceptanceGapRetained).toBe(true);
    expect(badResult.reason).toBe("bundled_connection_unconfigured");
  }, 60_000);

  it("verifies real Hermes bytecode packaged in iOS IPA, Android AAB/APK, iOS Simulator tar.gz, plain Metro JS, and large overflowed-header HBC bundles", () => {
    const prodEnv = {
      EXPO_PUBLIC_PASSENGER_MODE: "configured",
      EXPO_PUBLIC_PASSENGER_API_BASE_URL: `  ${SYNTH_API_URL}  `,
      EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: `  ${SYNTH_CALLBACK_URI}  `,
    };
    const prodExpected = makeExpected("production", prodEnv);
    const previewExpected = makeExpected("configured-preview", prodEnv);

    // 1. iOS IPA (Hermes HBC v96, deflate)
    const iosHbc = compileHermes(
      buildStandardHermesSource("ios", prodEnv, { includeDemo: true }),
    );
    const iosIpaPath = writeArtifact(
      ".ipa",
      buildZip([{ name: "Payload/app.app/main.jsbundle", data: iosHbc }]),
    );
    const iosResult = checker.verifyBundledConnectionArtifact({
      artifactPath: iosIpaPath,
      platform: "ios",
      profile: "production",
      expected: prodExpected,
      gitCommitHash: COMMIT_SHA,
    });
    expect(iosResult).toMatchObject({
      parentTaskId: checker.PARENT_TASK_ID,
      status: "verified",
      verified: true,
      acceptanceGapRetained: false,
      reason: null,
      binding: {
        platform: "ios",
        buildProfile: "production",
        gitCommitHash: COMMIT_SHA,
      },
      bundle: {
        archiveFormat: "zip",
        entryPath: "Payload/app.app/main.jsbundle",
        bundleFormat: "hermes-bytecode",
        hermesBytecodeVersion: 96,
      },
      checks: {
        artifactDownloaded: true,
        configReaderLocated: true,
        uninlinedEnvAbsent: true,
        effectiveConfigValid: true,
        modeMatches: true,
        apiBaseUrlMatches: true,
        oauthCallbackUriMatches: true,
        nativeIntentChecked: true,
        nativeIntentCallbackMatches: true,
      },
    });
    assertNoSensitiveLeaks(JSON.stringify(iosResult));

    // 2. Android AAB (Hermes HBC v96, base/assets/index.android.bundle, store)
    const androidHbc = compileHermes(
      buildStandardHermesSource("android", prodEnv),
    );
    const aabPath = writeArtifact(
      ".aab",
      buildZip([
        {
          name: "base/assets/index.android.bundle",
          data: androidHbc,
          method: "store",
        },
      ]),
    );
    const aabResult = checker.verifyBundledConnectionArtifact({
      artifactPath: aabPath,
      platform: "android",
      profile: "production",
      expected: prodExpected,
      gitCommitHash: COMMIT_SHA,
    });
    expect(aabResult.status).toBe("verified");
    expect(aabResult.verified).toBe(true);
    expect(aabResult.bundle.entryPath).toBe("base/assets/index.android.bundle");

    // 3. Android APK (configured-preview, assets/index.android.bundle, deflate)
    const apkPath = writeArtifact(
      ".apk",
      buildZip([
        { name: "assets/index.android.bundle", data: androidHbc },
      ]),
    );
    const apkResult = checker.verifyBundledConnectionArtifact({
      artifactPath: apkPath,
      platform: "android",
      profile: "configured-preview",
      expected: previewExpected,
      gitCommitHash: COMMIT_SHA,
    });
    expect(apkResult.status).toBe("verified");
    expect(apkResult.bundle.entryPath).toBe("assets/index.android.bundle");

    // 4. iOS Simulator .tar.gz (demo mode, Hermes HBC v96)
    const demoHbc = compileHermes(
      buildStandardHermesSource("ios", {
        EXPO_PUBLIC_PASSENGER_MODE: "demo",
      }),
    );
    const simTarGzPath = writeArtifact(
      ".tar.gz",
      buildTarGz([
        {
          name: "./drts-passenger-app.app/main.jsbundle",
          data: demoHbc,
        },
      ]),
    );
    const simResult = checker.verifyBundledConnectionArtifact({
      artifactPath: simTarGzPath,
      platform: "ios",
      profile: "preview-simulator",
      expected: null,
      gitCommitHash: COMMIT_SHA,
    });
    expect(simResult.status).toBe("verified");
    expect(simResult.bundle.archiveFormat).toBe("tar.gz");
    expect(simResult.bundle.entryPath).toBe(
      "drts-passenger-app.app/main.jsbundle",
    );
    expect(simResult.checks.modeMatches).toBe(true);
    expect(simResult.checks.apiBaseUrlMatches).toBeNull();
    expect(simResult.checks.oauthCallbackUriMatches).toBeNull();

    // 5. Plain Metro JS bundle (minified and unminified)
    for (const minify of [true, false]) {
      const jsSource = buildStandardHermesSource("ios", prodEnv, {
        minify,
        prefix: 'const dec = "__d(function(){})"; globalThis.__s = dec;',
      });
      const jsIpa = writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: Buffer.from(jsSource, "utf8"),
          },
        ]),
      );
      const jsRes = checker.verifyBundledConnectionArtifact({
        artifactPath: jsIpa,
        platform: "ios",
        profile: "production",
        expected: prodExpected,
      });
      expect(jsRes.status, `minify=${minify}`).toBe("verified");
      expect(jsRes.bundle.bundleFormat).toBe("metro-js");
      expect(jsRes.checks.nativeIntentCallbackMatches).toBe(true);
    }

    // 6. Large Hermes bundle with overflowed LargeFuncHeader before lib/config.ts
    const bigBody = Array.from(
      { length: 4000 },
      (_, i) => `x += obj.k${i % 40} + ${i};`,
    ).join("\n");
    const largeHbc = compileHermes(
      buildStandardHermesSource("android", prodEnv, {
        prefix: `function huge(obj){ let x = 0; ${bigBody} return x; } globalThis.__h = huge;`,
      }),
    );
    const largeResult = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".apk",
        buildZip([{ name: "assets/index.android.bundle", data: largeHbc }]),
      ),
      platform: "android",
      profile: "production",
      expected: prodExpected,
    });
    expect(largeResult.status).toBe("verified");
    expect(largeResult.verified).toBe(true);
  }, 60_000);

  it("distinguishes effective config from unrelated decoy strings and rejects invalid, un-inlined, and mismatched values", () => {
    const expected = makeExpected("production", {
      EXPO_PUBLIC_PASSENGER_MODE: "configured",
      EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
      EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
    });

    // Build 5 style: real demo module contains drtspassenger://auth/callback + decoy object matches expected
    const decoyHbc = compileHermes(
      buildStandardHermesSource(
        "ios",
        { EXPO_PUBLIC_PASSENGER_MODE: "configured" },
        {
          includeDemo: true,
          prefix: `globalThis.__decoy = { mode: "configured", apiBaseUrl: "${SYNTH_API_URL}", callbackUri: "${SYNTH_CALLBACK_URI}" };`,
        },
      ),
    );
    const decoyRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: decoyHbc }]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(decoyRes.status).toBe("invalid");
    expect(decoyRes.reason).toBe("bundled_connection_unconfigured");
    expect(decoyRes.verified).toBe(false);

    // Invalid bundled URL cases
    for (const badUrl of [
      "http://synth-http-leak-marker.example.invalid",
      "https://synth-query-leak-marker.example.invalid?x=1",
      "   ",
    ]) {
      const badHbc = compileHermes(
        buildStandardHermesSource("android", {
          EXPO_PUBLIC_PASSENGER_MODE: "configured",
          EXPO_PUBLIC_PASSENGER_API_BASE_URL: badUrl,
          EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
        }),
      );
      const res = checker.verifyBundledConnectionArtifact({
        artifactPath: writeArtifact(
          ".apk",
          buildZip([{ name: "assets/index.android.bundle", data: badHbc }]),
        ),
        platform: "android",
        profile: "production",
        expected,
      });
      expect(res.status).toBe("invalid");
      expect(res.reason).toBe("bundled_connection_unconfigured");
      assertNoSensitiveLeaks(JSON.stringify(res));
    }

    // Un-inlined process.env.EXPO_PUBLIC_* (Hermes HBC and plain JS)
    const preserveJs = buildStandardHermesSource(
      "ios",
      {
        EXPO_PUBLIC_PASSENGER_MODE: "configured",
        EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
        EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
      },
      { preserveEnvVars: true },
    );
    const uninlinedHbcRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(preserveJs),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(uninlinedHbcRes.status).toBe("invalid");
    expect(uninlinedHbcRes.reason).toBe("uninlined_expo_public_env");
    expect(uninlinedHbcRes.checks.uninlinedEnvAbsent).toBe(false);

    const uninlinedJsRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: Buffer.from(preserveJs, "utf8"),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(uninlinedJsRes.status).toBe("invalid");
    expect(uninlinedJsRes.reason).toBe("uninlined_expo_public_env");

    // Wrong API URL only
    const wrongApiRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              buildStandardHermesSource("ios", {
                EXPO_PUBLIC_PASSENGER_MODE: "configured",
                EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_OTHER_API_URL,
                EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
              }),
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(wrongApiRes.status).toBe("mismatch");
    expect(wrongApiRes.reason).toBe("bundled_api_base_url_mismatch");
    expect(wrongApiRes.checks.apiBaseUrlMatches).toBe(false);
    expect(wrongApiRes.checks.oauthCallbackUriMatches).toBe(true);

    // Wrong callback only
    const wrongCbRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              buildStandardHermesSource("ios", {
                EXPO_PUBLIC_PASSENGER_MODE: "configured",
                EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
                EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
                  SYNTH_OTHER_CALLBACK_URI,
              }),
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(wrongCbRes.status).toBe("mismatch");
    expect(wrongCbRes.reason).toBe("bundled_oauth_callback_uri_mismatch");

    // Both wrong
    const bothWrongRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              buildStandardHermesSource("ios", {
                EXPO_PUBLIC_PASSENGER_MODE: "configured",
                EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_OTHER_API_URL,
                EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
                  SYNTH_OTHER_CALLBACK_URI,
              }),
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(bothWrongRes.status).toBe("mismatch");
    expect(bothWrongRes.reason).toBe("bundled_connection_mismatch");

    // Wrong mode (demo inside production profile)
    const wrongModeRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              buildStandardHermesSource("ios", {
                EXPO_PUBLIC_PASSENGER_MODE: "demo",
              }),
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(wrongModeRes.status).toBe("mismatch");
    expect(wrongModeRes.reason).toBe("bundled_mode_mismatch");

    // +native-intent.ts callback mismatch
    const intentMismatchRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              buildStandardHermesSource(
                "ios",
                {
                  EXPO_PUBLIC_PASSENGER_MODE: "configured",
                  EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
                  EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
                },
                {
                  intentEnv: {
                    EXPO_PUBLIC_PASSENGER_MODE: "configured",
                    EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI:
                      SYNTH_OTHER_CALLBACK_URI,
                  },
                },
              ),
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(intentMismatchRes.status).toBe("mismatch");
    expect(intentMismatchRes.reason).toBe("native_intent_callback_mismatch");
    expect(intentMismatchRes.checks.nativeIntentCallbackMatches).toBe(false);
  }, 60_000);

  it("fails closed on missing files, unsupported formats, corrupt archives, duplicate candidates, and unparseable Hermes bytecode", () => {
    const prodEnv = {
      EXPO_PUBLIC_PASSENGER_MODE: "configured",
      EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
      EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
    };
    const expected = makeExpected("production", prodEnv);
    const validJs = buildStandardHermesSource("ios", prodEnv);
    const validHbc = compileHermes(validJs);

    // 1. Undownloaded / missing artifact
    const missingFile = checker.verifyBundledConnectionArtifact({
      artifactPath: path.join(tmpDir, "does-not-exist.ipa"),
      platform: "ios",
      profile: "production",
      expected,
      artifactDownloaded: false,
    });
    expect(missingFile.status).toBe("unknown");
    expect(missingFile.reason).toBe("artifact_not_downloaded");
    expect(missingFile.acceptanceGapRetained).toBe(true);

    // 2. Unsupported formats: HTML sign-in page, raw JS, tar.gz for Android
    for (const [label, buf, platform] of [
      ["html", Buffer.from("<html>Sign in</html>", "utf8"), "ios"],
      ["raw-js", Buffer.from(validJs, "utf8"), "ios"],
      [
        "android-targz",
        buildTarGz([{ name: "assets/index.android.bundle", data: validHbc }]),
        "android",
      ],
    ] as const) {
      const res = checker.verifyBundledConnectionArtifact({
        artifactPath: writeArtifact(`.${label}`, buf),
        platform,
        profile: "production",
        expected,
      });
      expect(res.status, label).toBe("unknown");
      expect(res.reason, label).toBe("unsupported_archive_format");
    }

    // 3. Corrupt ZIP & corrupt tar.gz
    const corruptZip = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(".ipa", Buffer.from("PK\x03\x04corrupt")),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(corruptZip.reason).toBe("corrupt_archive");

    const corruptGz = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".tar.gz",
        Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(corruptGz.reason).toBe("corrupt_archive");

    // 4. Missing bundle entry & cross-platform bundle mismatch
    const emptyEntry = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/Info.plist", data: Buffer.from("x") }]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(emptyEntry.reason).toBe("bundle_entry_missing");

    const wrongPlatformBundle = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".apk",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: validHbc }]),
      ),
      platform: "android",
      profile: "production",
      expected,
    });
    expect(wrongPlatformBundle.reason).toBe("bundle_entry_missing");

    // 5. Duplicate bundle candidates (iOS IPA and Android APK/AAB)
    const dupIpa = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          { name: "Payload/app.app/main.jsbundle", data: validHbc },
          { name: "Payload/other.app/main.jsbundle", data: validHbc },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(dupIpa.reason).toBe("duplicate_bundle_candidates");

    const dupAndroid = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".aab",
        buildZip([
          { name: "assets/index.android.bundle", data: validHbc },
          { name: "base/assets/index.android.bundle", data: validHbc },
        ]),
      ),
      platform: "android",
      profile: "production",
      expected,
    });
    expect(dupAndroid.reason).toBe("duplicate_bundle_candidates");

    // 6. Duplicate readNativePassengerBootstrapConfig exports (plain JS & Hermes HBC)
    const dupConfigSrc = `${validJs}\n${validJs}`;
    const dupJsRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: Buffer.from(dupConfigSrc, "utf8"),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(dupJsRes.reason).toBe("duplicate_config_reader_candidates");

    const dupHbcRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(dupConfigSrc),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(dupHbcRes.reason).toBe("duplicate_config_reader_candidates");

    // 7. Missing readNativePassengerBootstrapConfig
    const missingReaderRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([
          {
            name: "Payload/app.app/main.jsbundle",
            data: compileHermes(
              `__d(function(g,r,i,a,m,e,d){ e.other = "${SYNTH_API_URL}"; e.cb = "${SYNTH_CALLBACK_URI}"; });`,
            ),
          },
        ]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(missingReaderRes.reason).toBe("config_reader_not_found");

    // 8. Unsupported Hermes bytecode version (97) with expected strings still present
    const badVerHbc = Buffer.from(validHbc);
    badVerHbc.writeUInt32LE(97, 8);
    const badVerRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: badVerHbc }]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(badVerRes.status).toBe("unknown");
    expect(badVerRes.reason).toBe("unsupported_hermes_bytecode_version");
    expect(badVerRes.bundle.hermesBytecodeVersion).toBe(97);

    // 9. Truncated/corrupt Hermes bytecode v96
    const corruptHbc = Buffer.from(validHbc.subarray(0, Math.floor(validHbc.length / 2)));
    const corruptHbcRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: corruptHbc }]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(corruptHbcRes.status).toBe("unknown");
    expect(corruptHbcRes.reason).toBe("unparseable_hermes_bytecode");

    // 10. Dynamically computed non-static config value in Hermes
    const dynamicHbc = compileHermes(`
      __d(function(g,r,i,a,m,e,d){
        e.readNativePassengerBootstrapConfig = function(env = {
          mode: globalThis.__computeMode(),
          apiBaseUrl: "${SYNTH_API_URL}",
          callbackUri: "${SYNTH_CALLBACK_URI}"
        }) {
          if (env.mode === "demo") return { mode: "demo" };
          if (env.mode !== "configured") throw new Error("passenger_mode_unconfigured");
          if (!env.apiBaseUrl || !env.callbackUri) throw new Error("passenger_connection_unconfigured");
          return { mode: "configured", baseUrl: env.apiBaseUrl, callbackUri: env.callbackUri };
        };
      });
    `);
    const dynamicRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: dynamicHbc }]),
      ),
      platform: "ios",
      profile: "production",
      expected,
    });
    expect(dynamicRes.status).toBe("unknown");
    expect(dynamicRes.reason).toBe("config_value_not_statically_determinable");

    // 11. Missing expected connection file for configured profile
    const missingExpectedRes = checker.verifyBundledConnectionArtifact({
      artifactPath: writeArtifact(
        ".ipa",
        buildZip([{ name: "Payload/app.app/main.jsbundle", data: validHbc }]),
      ),
      platform: "ios",
      profile: "production",
      expected: null,
    });
    expect(missingExpectedRes.status).toBe("unknown");
    expect(missingExpectedRes.reason).toBe("expected_connection_missing");
  }, 60_000);

  it("updates the existing EAS receipt through the CLI with full binding, redaction, and hash mismatch protection", () => {
    const prodEnv = {
      EAS_BUILD_PROFILE: "production",
      EXPO_PUBLIC_PASSENGER_MODE: "configured",
      EXPO_PUBLIC_PASSENGER_API_BASE_URL: SYNTH_API_URL,
      EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI: SYNTH_CALLBACK_URI,
    };
    const expectedPath = path.join(tmpDir, "expected-cli.json");
    const cap = runCli(["--capture-expected", expectedPath], prodEnv);
    expect(cap.status, cap.stderr).toBe(0);
    expect(cap.stdout).toBe("");
    expect(cap.stderr).toBe("");
    const expectedText = readFileSync(expectedPath, "utf8");
    assertNoSensitiveLeaks(expectedText);

    const ipaBuf = buildZip([
      {
        name: "Payload/app.app/main.jsbundle",
        data: compileHermes(buildStandardHermesSource("ios", prodEnv)),
      },
    ]);
    const ipaPath = writeArtifact(".ipa", ipaBuf);
    const receiptPath = path.join(tmpDir, "receipt.json");
    writeFileSync(
      receiptPath,
      JSON.stringify({
        exitCode: 0,
        platform: "IOS",
        status: "FINISHED",
        buildProfile: "production",
        gitCommitHash: COMMIT_SHA,
        artifact: {
          bytes: ipaBuf.length,
          sha256: sha256(ipaBuf),
        },
      }),
      "utf8",
    );

    const cliOk = runCli([
      "--receipt",
      receiptPath,
      "--artifact",
      ipaPath,
      "--platform",
      "ios",
      "--profile",
      "production",
      "--expected-file",
      expectedPath,
      "--artifact-downloaded",
      "true",
    ]);
    expect(cliOk.status, cliOk.stderr).toBe(0);
    assertNoSensitiveLeaks(cliOk.stdout + cliOk.stderr);
    const updatedReceipt = readFileSync(receiptPath, "utf8");
    assertNoSensitiveLeaks(updatedReceipt);
    const parsedReceipt = JSON.parse(updatedReceipt) as {
      status: string;
      gitCommitHash: string;
      connectionReadback: ConnectionReadbackReceipt;
    };
    expect(parsedReceipt.status).toBe("FINISHED");
    expect(parsedReceipt.gitCommitHash).toBe(COMMIT_SHA);
    expect(parsedReceipt.connectionReadback.verified).toBe(true);
    expect(parsedReceipt.connectionReadback.binding.artifactSha256).toBe(
      sha256(ipaBuf),
    );

    // Tampered receipt artifact hash must fail closed
    const tamperReceiptPath = path.join(tmpDir, "receipt-tamper.json");
    writeFileSync(
      tamperReceiptPath,
      JSON.stringify({
        exitCode: 0,
        platform: "IOS",
        status: "FINISHED",
        buildProfile: "production",
        gitCommitHash: COMMIT_SHA,
        artifact: {
          bytes: ipaBuf.length,
          sha256: "0".repeat(64),
        },
      }),
      "utf8",
    );
    const cliTamper = runCli([
      "--receipt",
      tamperReceiptPath,
      "--artifact",
      ipaPath,
      "--platform",
      "ios",
      "--profile",
      "production",
      "--expected-file",
      expectedPath,
    ]);
    expect(cliTamper.status).toBe(1);
    const tamperedParsed = JSON.parse(
      readFileSync(tamperReceiptPath, "utf8"),
    ) as { connectionReadback: ConnectionReadbackReceipt };
    expect(tamperedParsed.connectionReadback.status).toBe("unknown");
    expect(tamperedParsed.connectionReadback.reason).toBe(
      "artifact_hash_mismatch",
    );
    assertNoSensitiveLeaks(
      cliTamper.stdout + cliTamper.stderr + JSON.stringify(tamperedParsed),
    );
  }, 60_000);

  it("wires build-passenger-native.yml to reuse the single build, env:exec, downloaded artifact, and redacted receipt", () => {
    const workflow = readFileSync(workflowPath, "utf8");
    const easBuildCalls = workflow.match(/eas-cli@21\.4\.0 build\b/g) ?? [];
    const easEnvExecCalls =
      workflow.match(/eas-cli@21\.4\.0 env:exec\b/g) ?? [];
    expect(easBuildCalls).toHaveLength(1);
    expect(easEnvExecCalls).toHaveLength(1);
    expect(workflow).toContain(
      "node scripts/check-bundled-connection.mjs --capture-expected",
    );
    expect(workflow).toContain('node scripts/check-bundled-connection.mjs "${verify_args[@]}"');
    expect(workflow).toContain('--artifact "$RUNNER_TEMP/passenger-artifact"');
    expect(workflow).toContain('--receipt "$receipt"');
    expect(workflow).toContain('rm -f "$RUNNER_TEMP/passenger-expected-connection.json"');

    const uploadSection = workflow.slice(
      workflow.indexOf("Preserve the redacted configuration and build receipt"),
    );
    expect(uploadSection).toContain("passenger-eas-config.log");
    expect(uploadSection).toContain("passenger-eas-build-receipt.json");
    expect(uploadSection).not.toContain("passenger-expected-connection.json");
    expect(uploadSection).not.toContain("passenger-artifact");
  });
});
