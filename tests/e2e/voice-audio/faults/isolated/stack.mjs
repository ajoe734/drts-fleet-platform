// The processes of one isolated run: the pinned PBX, the formal API and the
// formal Worker, all on loopback. asterisk/isolated/run.mjs starts the same
// three but exports nothing, so its steps are repeated here.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAsteriskDriver } from "../../asterisk/asterisk-driver.mjs";
import {
  amendTemplate,
  prepareStaging,
} from "../../asterisk/isolated/staging.mjs";
import { PINS } from "../../asterisk/readiness.mjs";

const run = promisify(execFile);
const repo = `${import.meta.dirname}/../../../../..`;
const asterisk = `${repo}/tests/e2e/voice-audio/asterisk/isolated`;

export const ENDPOINT = "spike-endpoint";
export const APP = "media-spike";
export const CALLER = "+886900000123"; // Synthetic.
export const PRINCIPAL = "isolated-voice-media-worker";
export const EMAIL = "voice-media-worker@isolated.invalid";
export const PORTS = {
  observer: 18079,
  api: 18080,
  ari: 18088,
  relay: 18089,
  identity: 18090,
  worker: 18091,
  provider: 18092,
};
export const API = `http://127.0.0.1:${PORTS.api}`;
export const OBSERVER = `http://127.0.0.1:${PORTS.observer}`;

/** Every credential made for this run. None of them may reach the evidence. */
export const secrets = [];
const secret = (encoding = "hex") => {
  const value = randomBytes(32).toString(encoding);
  secrets.push(value);
  return value;
};

/** The key that signs session capabilities, for the run's own receipt query. */
export const keyRing = JSON.stringify([
  {
    kid: "isolated-voice",
    status: "active",
    algorithm: "HS256",
    privateKey: secret(),
  },
]);

export const save = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
export const log = (path) => openSync(path, "ax", 0o600);
export const text = async (command, args) =>
  (await run(command, args, { timeout: 10_000 })).stdout;

/** Every listening socket and process, so that a leftover of any kind shows. */
export async function inventory() {
  const sockets = (await text("ss", ["-Hnlut"]))
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/u))
    .map((columns) => `${columns[0]} ${columns[4]}`);
  const processes = readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name))
    .flatMap((pid) => {
      try {
        return [`${pid} ${readFileSync(`/proc/${pid}/comm`, "utf8").trim()}`];
      } catch {
        return []; // It ended while being listed.
      }
    })
    // PostgreSQL starts and ends its own helpers.
    .filter((entry) => !entry.endsWith(" postgres"));
  return [...sockets, ...processes];
}

export async function until(what, test, timeoutMs, everyMs = 20) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`Timed out: ${what}`);
    await delay(everyMs);
  }
}

export const exited = (child) =>
  child.exitCode !== null || child.signalCode !== null;

export async function stop(child, graceMs = 20_000) {
  if (exited(child)) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const timer = new AbortController();
  const late = delay(graceMs, "late", { signal: timer.signal }).catch(() => {});
  if ((await Promise.race([exit, late])) === "late") {
    child.kill("SIGKILL");
    await exit;
  }
  timer.abort();
}

// ---- PBX --------------------------------------------------------------------

/** verify_pbx.py checks the archive, manifest, source lock and every ELF file. */
export const attestPackage = (archive) =>
  run("python3", ["-B", `${asterisk}/verify_pbx.py`, archive], {
    timeout: 60_000,
  });

export const buildOf = (runNamespaceHash) => ({
  runNamespaceHash,
  sourceCommit: PINS.sourceCommit,
  asteriskVersion: PINS.asteriskVersion,
  pjprojectVersion: PINS.pjprojectVersion,
  srtpVersion: PINS.srtpVersion,
  requiredTimingModule: PINS.requiredTimingModule,
  preflightExitCode: 0,
});

export async function stagePbx(stage, archive, { dnis }) {
  mkdirSync(stage, { mode: 0o700 });
  await run("tar", ["-xzf", archive, "-C", stage], { timeout: 30_000 });
  const password = secret();
  process.env.VOICE_SPIKE_ARI_PASSWORD = password;
  prepareStaging(stage, { dnis });
  delete process.env.VOICE_SPIKE_ARI_PASSWORD;
  // The scenario caller has no number of its own. A trunk would supply one.
  const dialplan = `${stage}/etc/extensions.conf`;
  writeFileSync(
    dialplan,
    amendTemplate(readFileSync(dialplan, "utf8"), "${CALLERID(num)}", CALLER),
  );
  return password;
}

async function runCommand(binary, args, { cwd, env, timeoutMs, signal }) {
  try {
    const options = { cwd, env, signal, timeout: timeoutMs };
    return {
      exitCode: 0,
      signal: null,
      ...(await run(binary, args, options)),
    };
  } catch (error) {
    return {
      exitCode: typeof error.code === "number" ? error.code : null,
      signal: error.signal ?? null,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
      timedOut: error.killed === true,
      truncated: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    };
  }
}

export const wallClock = {
  now: () => performance.now(),
  sleep: (ms, options) => delay(ms, undefined, options),
};

export const pbxDriver = (stage, consolePath) =>
  createAsteriskDriver({
    stagingRoot: stage,
    clock: wallClock,
    runCommand,
    spawnProcess: (binary, args, options) => {
      const output = log(consolePath);
      return spawn(binary, args, {
        ...options,
        stdio: ["ignore", output, output],
      });
    },
    stopGraceMs: 5000,
  });

export async function ari(password, { method, path, signal }) {
  const response = await fetch(`http://127.0.0.1:${PORTS.ari}/ari${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${APP}:${password}`).toString("base64")}`,
    },
    signal,
  });
  const body = await response.text();
  return { status: response.status, body: body ? JSON.parse(body) : undefined };
}

// ---- API and Worker -----------------------------------------------------------

export async function startApi({
  logPath,
  connectionString,
  fixture,
  identityOrigin,
  candidateSha,
  places,
}) {
  const output = log(logPath);
  const preloads = [
    `${asterisk}/google-identity.mjs`,
    `${import.meta.dirname}/api-preload.mjs`,
  ];
  const child = spawn(
    process.execPath,
    [...preloads.flatMap((file) => ["--import", file]), "dist/main.js"],
    {
      cwd: `${repo}/apps/api`,
      stdio: ["ignore", output, output],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        AUTH_MODE: "test",
        API_HOST: "127.0.0.1",
        API_PORT: String(PORTS.api),
        DATABASE_URL: connectionString,
        DRTS_CANDIDATE_SHA: candidateSha,
        JWT_KEY_RING_JSON: keyRing,
        CONTROLLED_DOWNLOAD_SIGNING_SECRET: secret(),
        VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION: "isolated",
        VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY: secret("base64"),
        REPORTING_SNAPSHOT_SCHEDULER_ENABLED: "false",
        VOICE_ISOLATED_IDENTITY_ORIGIN: identityOrigin,
        VOICE_FAULT_PLACES: JSON.stringify(places),
        MAP_PROVIDER_BACKEND: "google",
        MAP_PROVIDER_MODE: "external",
        MAP_PROVIDER_NAME: "google",
        GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
        GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
        GOOGLE_MAPS_ROUTES_API_KEY: "synthetic",
        VOICE_PBX_ROUTE_PROFILE_ID: fixture.routeProfileId,
        VOICE_PBX_ROUTE_PROFILE_VERSION: String(fixture.routeProfileVersion),
        VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS: JSON.stringify([
          {
            brandId: fixture.brandId,
            operatorId: fixture.agentId,
            endpointName: fixture.agentEndpoint,
          },
        ]),
        WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS: JSON.stringify([
          {
            principalId: PRINCIPAL,
            serviceAccountEmail: EMAIL,
            scopes: ["voice:capability:issue"],
            allowedTokenAudiences: [API],
            routeScopes: ["* /api/callcenter/*"],
          },
        ]),
      },
    },
  );
  try {
    await until(
      "the API is healthy",
      async () => {
        if (exited(child)) throw new Error("The API exited during startup");
        return (await fetch(`${API}/api/health`).catch(() => undefined))?.ok;
      },
      60_000,
      200,
    );
  } catch (error) {
    await stop(child);
    throw error;
  }
  return child;
}

/** Returns the ChildProcess at once. The Worker's API goes through OBSERVER. */
export function startWorker({ logPath, password, identityOrigin, onReport }) {
  const output = log(logPath);
  const child = spawn(
    process.execPath,
    [
      "--import",
      `${asterisk}/google-identity.mjs`,
      `${import.meta.dirname}/worker-entry.mjs`,
    ],
    {
      cwd: `${repo}/apps/voice-media-worker`,
      stdio: ["ignore", output, output, "ipc"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        VOICE_MEDIA_PORT: String(PORTS.worker),
        VOICE_MEDIA_INTERNAL_KEY: secret(),
        // The API serves its routes under /api, and the Worker does not add it.
        VOICE_API_BASE_URL: `${OBSERVER}/api`,
        VOICE_API_WORKLOAD_AUDIENCE: API,
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "openai_realtime",
        VOICE_NATIVE_REALTIME_API_KEY: "scripted-peer-no-provider",
        VOICE_FAULT_PROVIDER_URL: `ws://127.0.0.1:${PORTS.provider}`,
        VOICE_PBX_ARI_HTTP_BASE_URL: `http://127.0.0.1:${PORTS.ari}`,
        VOICE_PBX_ARI_WS_BASE_URL: `ws://127.0.0.1:${PORTS.relay}`,
        VOICE_PBX_ARI_USERNAME: APP,
        VOICE_PBX_ARI_PASSWORD: password,
        VOICE_PBX_STASIS_APP_NAME: APP,
        VOICE_PBX_CARRIER_ENDPOINT_NAME: ENDPOINT,
        VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
        VOICE_ISOLATED_IDENTITY_ORIGIN: identityOrigin,
      },
    },
  );
  child.on("message", onReport);
  return child;
}
