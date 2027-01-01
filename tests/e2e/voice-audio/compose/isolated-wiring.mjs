// VOICE-E2E-COMPOSE-001-DEV-27 under VOICE-E2E-COMPOSE-001. What the `api_db`,
// `asterisk` and `worker` stage factories need to run in Docker on one loopback
// interface: how each process is started and stopped, and the readers that say
// what is running.
//
// Importing this module and calling a factory start nothing and read no setting.
// The deadlines, the order and the verdicts stay with the three stage modules.
// The settings, limits and sources are in README.md, "Isolated wiring".

import { listenBatchSwitch, numberedDialplan } from "./concurrent-calls.mjs";
import { batchLine, readBookingBatch } from "./booking-integration.mjs";
import {
  bookingLine,
  readBookingInput,
  openBookingDatabase,
} from "./dispatch-isolation.mjs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { pcm16LeToUlaw } from "../sip-to-llm-sim/audio-synth.mjs";
import { startObjectStore } from "../provider/full-booking/object-store.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAsteriskDriver } from "../asterisk/asterisk-driver.mjs";
import { startAriRelay } from "../asterisk/isolated/ari-relay.mjs";
import { createProviderStageFactory } from "./provider-stage.mjs";
import { originalContactFixture } from "./callback-race.mjs";
import { openCall, observeBookingApi } from "./drive-call.mjs";
import {
  amendTemplate,
  prepareStaging,
} from "../asterisk/isolated/staging.mjs";
import { PINS } from "../asterisk/readiness.mjs";
import { digestBytes, fixtureSha256 } from "../evidence/format.mjs";
import { createApiDbStageFactory } from "./api-db-stage.mjs";
import { createAsteriskStageFactory } from "./asterisk-stage.mjs";
import {
  createResourceReadback,
  RUN_NAMESPACE_LABEL,
} from "./resource-readback.mjs";
import { createWorkerStageFactory } from "./worker-stage.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const API_PACKAGE = here("../../../../apps/api/package.json");
// The tsconfig of apps/api maps the workspace packages to type declarations,
// which load as empty modules. This one maps them to what `pnpm build` wrote.
const PRODUCT_TSCONFIG = here("../asterisk/isolated/tsconfig.json");
const PRODUCT = here("../asterisk/isolated/database.ts");
const VERIFY_PBX = here("../asterisk/isolated/verify_pbx.py");
const FIXTURE = here("../../../fixtures/voice-customer-service/cases-86.json");
const CORPUS = here("../../../fixtures/voice-audio-e2e/manifest.json");

// Names and ports of the PBX as sip-ua-preflight/config.mjs writes them, and the
// two service ports that asterisk/isolated/run.mjs uses beside them.
const RELAY = 18092;
const IDENTITY = "http://127.0.0.1:18093";
const EMAIL = "voice-media-worker@isolated.invalid";
const APP = "media-spike";
const ENDPOINT = "spike-endpoint";
const PORTS = Object.freeze({
  api: 18080,
  ari: 18088,
  worker: 18091,
  recording: 18096,
});
const at = (port) => `127.0.0.1:${port}`;

export const STAGE_LABEL = "drts.voice-e2e.stage";

/** Reasons in README.md, "Time limits". All in milliseconds. */
export const LIMITS = Object.freeze({
  // 180 s for the migration in api-db/postgres-run.ts and 20 s for the API.
  apiDbStage: 200_000,
  apiStart: 20_000,
  // With DROP DATABASE's own 20 s these stay below `releaseMs` in ../run.mjs.
  apiStopGrace: 10_000,
  apiKillGrace: 3_000,
  asteriskStage: 40_000,
  asteriskStop: 15_000,
  asteriskStopGrace: 5_000,
  workerStage: 25_000,
  // One Docker command, HTTP request or package check.
  command: 5_000,
  packageCheck: 20_000,
  // For a container that Docker still creates when its stage has given up.
  lateRemoval: 60_000,
  poll: 100,
});

const SETTINGS = Object.freeze({
  apiImage: "VOICE_COMPOSE_API_IMAGE",
  workerImage: "VOICE_COMPOSE_WORKER_IMAGE",
  pbxImage: "VOICE_COMPOSE_PBX_IMAGE",
  pbxPackage: "VOICE_COMPOSE_PBX_PACKAGE",
  network: "VOICE_COMPOSE_NETWORK",
  work: "VOICE_COMPOSE_WORK",
  logs: "VOICE_COMPOSE_LOGS",
});
// A digest from a registry on this host, so a tag cannot move under the run.
const LOOPBACK_IMAGE =
  /^127\.0\.0\.1:\d+\/[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/u;
const LOOPBACK_REGISTRY = /^127\.0\.0\.1:\d+\//u;

const run = promisify(execFile);

// The Worker settings are measured from its actual process, including the
// endpoint. Keep that endpoint fixed in the runner's private network namespace.
// The underlying versioned S3 test server still allocates a fresh bucket,
// credentials and ephemeral port on each run.
async function startRecordingStore() {
  const bucket = await startObjectStore();
  const peers = new Set();
  const { port } = new URL(bucket.environment.VOICE_RECORDING_S3_ENDPOINT);
  const server = createServer((client) => {
    const upstream = createConnection({
      host: "127.0.0.1",
      port: Number(port),
    });
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      peers.add(socket);
      socket.on("error", drop);
      socket.once("close", () => {
        peers.delete(socket);
        drop();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  try {
    server.listen(PORTS.recording, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    await bucket.close();
    throw error;
  }
  return {
    objects: bucket.objects,
    environment: {
      ...bucket.environment,
      VOICE_RECORDING_S3_ENDPOINT: "http://" + at(PORTS.recording),
    },
    async close() {
      try {
        const closed = once(server, "close");
        server.close();
        for (const socket of peers) socket.destroy();
        await closed;
      } finally {
        await bucket.close();
      }
    },
  };
}

/** The outside world. Tests replace single entries. */
export const isolatedSystem = Object.freeze({
  startRecordingStore,
  startAriRelay,
  limits: LIMITS,
  environment: process.env,
  observeBookingApi,
  spawn,
  /** Runs a program to its end and resolves with `{ stdout, stderr }`. */
  command: (file, args, options) =>
    run(file, args, { maxBuffer: 64 * 1024 * 1024, ...options }),
  commandSync: (file, args, options) =>
    execFileSync(file, args, {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      ...options,
    }),
  fetch: (...args) => globalThis.fetch(...args),
  sleep: (ms, options) => delay(ms, undefined, options),
  now: () => performance.now(),
  secret: (encoding = "hex") => randomBytes(32).toString(encoding),
  /** Rejects if anything already listens there. */
  async claimPort(port) {
    const server = createServer().listen(port, "127.0.0.1");
    await once(server, "listening");
    server.close();
    await once(server, "close");
  },
  /**
   * The product's TypeScript, through the tsx of apps/api and only for this
   * call. Loaded when a run needs it, so a refused request needs no install.
   */
  loadProduct() {
    process.env.TSX_TSCONFIG_PATH = PRODUCT_TSCONFIG;
    const requireApi = createRequire(API_PACKAGE);
    // Its services log to stdout, which belongs to the report of ../run.mjs.
    requireApi("@nestjs/common").Logger.overrideLogger(false);
    const { require: requireTs } = requireApi("tsx/cjs/api");
    const load = (path) =>
      requireTs(here(path), fileURLToPath(import.meta.url));
    return {
      ...requireTs(PRODUCT, fileURLToPath(import.meta.url)),
      loadDispatchDatabase: () => ({
        hostedControlUrl: load("../api-db/postgres-run.ts").hostedControlUrl,
        DatabaseService: load("../../../../apps/api/src/common/db/index.ts")
          .DatabaseService,
        Pool: requireApi("pg").Pool,
      }),
      loadContactCrypto: () =>
        load(
          "../../../../apps/api/src/modules/voice-booking/voice-dialogue-snapshot-crypto.ts",
        ),
      loadCallModules: () => ({
        stationaryDriver: (database) => ({
          registry: new (load(
            "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository.ts",
          ).RegulatoryRegistryRepository)(database),
          withinRadius: load(
            "../../../../apps/api/src/modules/driver-settings/owned-dispatch-radius.ts",
          ).withinOwnedDispatchRadius,
        }),
        PbxGateway: load(
          "../../../../apps/voice-media-worker/src/pbx/pbx-gateway.ts",
        ).PbxGateway,
        ...load("../provider/worker-profile.ts"),
        ...load("../provider/native-tool-events.ts"),
        ...load(
          "../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts",
        ),
        ...load(
          "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts",
        ),
        ...load(
          "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service.ts",
        ),
        triggerDb: load("../faults/isolated/database.ts"),
        ...load("../provider/full-booking/database.ts"),
        ...load("../api-db/readback.ts"),
        ...load(
          "../../../../apps/voice-media-worker/src/recording/object-store-recorder.ts",
        ),
        ...load(
          "../../../../apps/voice-media-worker/src/recording/immutable-manifest.ts",
        ),
        ...load(
          "../../../../apps/voice-media-worker/src/recording/final-manifest.ts",
        ),
        ...load(
          "../../../../apps/voice-media-worker/src/recording/pbx-recorded-playback.ts",
        ),
        VoiceBookingRepository: load(
          "../../../../apps/api/src/modules/voice-booking/voice-booking.repository.ts",
        ).VoiceBookingRepository,
        ...load(
          "../../../../apps/voice-media-worker/src/providers/native-voice/current-time-context.ts",
        ),
      }),
    };
  },
});

function readSettings(environment) {
  const settings = Object.fromEntries(
    Object.entries(SETTINGS).map(([key, name]) => {
      if (!environment[name]) throw new Error(`Missing ${name}`);
      return [key, environment[name]];
    }),
  );
  // Where Docker finds `work`, if this process sees it under another path.
  settings.source = environment.VOICE_COMPOSE_SOURCE || here("../");
  settings.workSource = environment.VOICE_COMPOSE_WORK_SOURCE || settings.work;
  for (const key of ["apiImage", "workerImage"]) {
    if (!LOOPBACK_IMAGE.test(settings[key])) {
      throw new Error(`${SETTINGS[key]} must be a loopback registry digest`);
    }
  }
  // The Worker listens on every interface, so the network namespace has to be a
  // private one: that of the container in which this process runs.
  if (!/^container:[\w.-]+$/u.test(settings.network)) {
    throw new Error(`${SETTINGS.network} must be container:<name or ID>`);
  }
  // api-db/postgres-run.ts reads the migrations relative to the checkout.
  if (!existsSync("operations/database/db-apply.sh")) {
    throw new Error("Expected to run in the root of the checkout");
  }
  return settings;
}

/**
 * One container in the foreground of its `docker run`, in the shape of a
 * ChildProcess. `exit` means that the container is gone, not only its client.
 */
class ContainerProcess extends EventEmitter {
  exitCode = null;
  signalCode = null;
  #system;
  #name;
  #client;
  #requested = null;

  constructor(system, name, client, onGone) {
    super();
    this.#system = system;
    this.#name = name;
    this.#client = client;
    client.on("error", (error) => {
      // Without a process ID nothing was started, and no `exit` follows.
      if (client.pid === undefined) onGone?.();
      this.emit("error", error);
    });
    client.once("exit", async (code, signal) => {
      // `--rm` has removed the container before a client ends on its own.
      const alone = await this.#removed();
      while (!alone) {
        await this.#docker(["rm", "--force", this.#name]);
        if (await this.#removed()) break;
        await this.#system.sleep(this.#system.limits.poll);
      }
      onGone?.();
      this.exitCode = alone ? code : null;
      this.signalCode = alone ? signal : "SIGKILL";
      this.emit("exit", this.exitCode, this.signalCode);
    });
  }

  get pid() {
    return this.#client.pid;
  }

  get ended() {
    return this.exitCode !== null || this.signalCode !== null;
  }

  /**
   * Docker may still be creating the container. SIGTERM is repeated until Docker
   * took it. `docker rm --force` succeeds without a container too, so SIGKILL is
   * repeated until the client has ended.
   */
  kill(signal) {
    // Already being repeated.
    if (this.#requested === "SIGKILL") return true;
    this.#requested = signal;
    void this.#deliver(signal);
    return true;
  }

  async #deliver(signal) {
    const args =
      signal === "SIGKILL"
        ? ["rm", "--force", this.#name]
        : ["kill", "--signal", signal, this.#name];
    const client = this.#client;
    while (
      (client.exitCode ?? client.signalCode) === null &&
      this.#requested === signal
    ) {
      if ((await this.#docker(args)) && signal !== "SIGKILL") return;
      await this.#system.sleep(this.#system.limits.poll);
    }
  }

  async #docker(args) {
    try {
      return await docker(this.#system, args);
    } catch {
      return null;
    }
  }

  async #removed() {
    const found = await this.#docker([
      ...["container", "ls", "--all", "--quiet"],
      ...["--filter", `name=^/${this.#name}$`],
    ]);
    return found !== null && found.stdout.trim() === "";
  }
}

/** Not the same as a stage that failed and left nothing behind. */
class ContainerNotRemovedError extends Error {
  constructor(stageId, cause) {
    super(`The ${stageId} container is still there`, { cause });
    this.name = "ContainerNotRemovedError";
    this.code = `${stageId}_container_not_removed`;
    this.reason = "container_not_removed";
  }
}

const docker = (system, args, options) =>
  system.command("docker", args, {
    timeout: system.limits.command,
    ...options,
  });

/**
 * Starts one stage's container. `environment` is passed by name, so that no
 * value shows in a command line.
 */
function startContainer(
  system,
  { settings, runNamespaceHash, containers },
  { name, stage, image, environment = {}, options = [], command = [], onGone },
) {
  const output = openSync(`${settings.logs}/${name}.log`, "ax", 0o600);
  try {
    const client = system.spawn(
      "docker",
      [
        ...["run", "--rm", "--init", "--pull", "never", "--name", name],
        ...["--label", `${RUN_NAMESPACE_LABEL}=${runNamespaceHash}`],
        ...["--label", `${STAGE_LABEL}=${stage}`],
        ...["--network", settings.network, "--no-healthcheck"],
        ...["--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL"],
        ...["--security-opt", "no-new-privileges"],
        ...["--user", `${process.getuid()}:${process.getgid()}`],
        ...["--memory", "2g", "--pids-limit", "512"],
        ...Object.keys(environment).flatMap((key) => ["--env", key]),
        ...options,
        image,
        ...command,
      ],
      {
        env: { ...system.environment, ...environment },
        stdio: ["ignore", output, output],
        // A Ctrl-C belongs to run.mjs, which then stops the container itself.
        detached: true,
      },
    );
    const container = new ContainerProcess(system, name, client, onGone);
    // Without a process ID there is nothing to wait for.
    if (client.pid !== undefined) containers.set(stage, container);
    return container;
  } finally {
    closeSync(output);
  }
}

async function ended(system, container, timeoutMs) {
  const deadline = system.now() + timeoutMs;
  while (!container.ended && system.now() < deadline) {
    await system.sleep(system.limits.poll);
  }
  return container.ended;
}

/** SIGTERM, then removal. Throws unless the API ran until now and ended well. */
async function stopApi(system, container) {
  const early = container.ended;
  if (!early) container.kill("SIGTERM");
  if (!(await ended(system, container, system.limits.apiStopGrace))) {
    container.kill("SIGKILL");
    if (!(await ended(system, container, system.limits.apiKillGrace))) {
      throw new Error("The API container is still there");
    }
  }
  // Nest closes the application on SIGTERM and then repeats the signal. After a
  // removal the exit code is another one.
  if (early || ![0, 143].includes(container.exitCode)) {
    throw new Error("The API did not shut down on request");
  }
}

// VoiceLocationService joins locality, road/landmark and description with
// spaces. Accept only complete B01 queries, including repeated correct clues.
const bookingQueries = (districts, clues, stops) =>
  ["", ...districts].flatMap((district) =>
    ["", ...clues].flatMap((clue) =>
      stops.map((stop) => [district, clue, stop].filter(Boolean).join(" ")),
    ),
  );
const park = ["南港軟體園區二期", "示例南港軟體園區二期"];

export const bookingGeoEnvironment = (fixture) => ({
  VOICE_FAULT_PLACES: JSON.stringify([
    {
      placeId: "audio-pickup",
      queries: bookingQueries(
        ["信義區", "示例信義區", "示例市信義區"],
        ["松壽路"],
        [
          "松壽路20號",
          "松壽路 20號",
          "信義區松壽路20號",
          "示例信義區松壽路20號",
          "示例市信義區松壽路20號",
        ],
      ),
      address: "示例市信義區松壽路20號",
      point: fixture.pickup,
    },
    {
      placeId: "audio-dropoff",
      queries: bookingQueries(
        ["南港區", "示例南港區", "示例市南港區"],
        park,
        park,
      ),
      address: "示例市南港區園區街3號",
      point: fixture.dropoff,
    },
  ]),
  MAP_PROVIDER_BACKEND: "google",
  MAP_PROVIDER_MODE: "external",
  MAP_PROVIDER_NAME: "google",
  GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
  GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
  GOOGLE_MAPS_ROUTES_API_KEY: "synthetic",
});

const apiEnvironment = (system, connectionString, fixture) => ({
  NODE_ENV: "test",
  DRTS_CANDIDATE_SHA: system.environment.VOICE_ISOLATED_CANDIDATE_SHA,
  AUTH_MODE: "test",
  ...bookingGeoEnvironment(fixture),
  VOICE_ISOLATED_IDENTITY_ORIGIN: IDENTITY,
  WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS: JSON.stringify([
    {
      principalId: "isolated-voice-media-worker",
      serviceAccountEmail: EMAIL,
      scopes: ["voice:capability:issue"],
      allowedTokenAudiences: [`http://${at(PORTS.api)}`],
      routeScopes: ["* /api/callcenter/*"],
    },
  ]),
  API_HOST: "127.0.0.1",
  API_PORT: String(PORTS.api),
  DATABASE_URL: connectionString,
  JWT_KEY_RING_JSON: JSON.stringify([
    {
      kid: "isolated-voice",
      status: "active",
      algorithm: "HS256",
      privateKey: system.secret(),
    },
  ]),
  CONTROLLED_DOWNLOAD_SIGNING_SECRET: system.secret(),
  // Without a key the API answers 503 once a call has a caller's number.
  VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION: "isolated",
  VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY: system.secret("base64"),
  REPORTING_SNAPSHOT_SCHEDULER_ENABLED: "false",
  VOICE_PBX_ROUTE_PROFILE_ID: fixture.routeProfileId,
  VOICE_PBX_ROUTE_PROFILE_VERSION: String(fixture.routeProfileVersion),
  VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS: JSON.stringify([
    {
      brandId: fixture.brandId,
      operatorId: fixture.agentId,
      endpointName: fixture.agentEndpoint,
    },
  ]),
});

async function apiAnswers(system, port = PORTS.api) {
  try {
    const answer = await system.fetch(`http://${at(port)}/api/health`, {
      signal: AbortSignal.timeout(system.limits.command),
    });
    await answer.arrayBuffer();
    return answer.ok;
  } catch {
    return false;
  }
}

// The booking fixture binds recording to its own synthetic inbound line.
// Step 1 uses a different line with the same endpoint and resource scope.
function basicNumber(dnis) {
  if (!/^700[0-9]{1,39}$/u.test(dnis))
    throw new Error("Invalid synthetic booking line");
  return "701" + dnis.slice(3);
}

export function recordingPolicy(current) {
  current.notices = new Map();
  const marker = (hz) => {
    const pcm = Buffer.alloc(16000);
    for (let i = 0; i < 8000; i++)
      pcm.writeInt16LE(
        Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / 8000)),
        2 * i,
      );
    const ulaw = Buffer.from(pcm16LeToUlaw(pcm));
    const sha256 = digestBytes(ulaw);
    current.notices.set(sha256, ulaw);
    return { sha256, format: "ulaw" };
  };
  return {
    consentEvidenceRef: "synthetic-spike-consent-v1",
    disclosureTextVersion: "disclosure-v1",
    noticeAudio: { ...marker(520), expectedDigit: "1" },
    pairedDisclosureAudio: marker(740),
  };
}

function stageNotices(current) {
  const directory = current.settings.work + "/notice";
  mkdirSync(directory, { mode: 0o700 });
  current.noticeDirectory = directory;
  for (const [hash, audio] of current.notices) {
    writeFileSync(directory + "/" + hash + ".ulaw", audio, {
      flag: "wx",
      mode: 0o600,
    });
  }
}
// A second instance of the same immutable API image owns the separate
// booking database. The caller uses the same Asterisk, Worker and provider.
const BOOKING_API_PORT = 18083;

const extraName = (i) => (i ? "booking_api-" + i : "booking_api");
const extraPort = (i) => BOOKING_API_PORT + i;
const returnPort = (i) => 18110 + i;
async function settleAll(work) {
  const results = await Promise.allSettled(work);
  const failed = results.find((s) => s.status === "rejected");
  if (failed) throw failed.reason;
}
function extraApis(current) {
  return (
    current.batch?.lines ?? (current.bookingPair ? [current.bookingPair] : [])
  );
}

async function startRouting(system, current, proxy, signal) {
  if (!(await current.emptyPbx(signal)))
    throw new Error("Media session still active");
  const lines = extraApis(current);
  for (const [i] of lines.entries()) {
    const other = current.containers.get(extraName(i));
    if (!other || other.ended || !(await apiAnswers(system, extraPort(i))))
      throw new Error("Missing booking API");
  }
  await current.observer.close();
  current.observer = undefined;
  const observe = (i, port) =>
    system.observeBookingApi({
      inline: Boolean(current.batch),
      baseUrl: "http://" + at(extraPort(i)) + "/api",
      candidateSha: current.candidateSha,
      port,
    });
  if (!current.batch) {
    current.observer = await observe(0, proxy);
    return;
  }
  const { batch } = current;
  // Register cleanup first, including partially constructed routes.
  current.observer = {
    close: async () => {
      await settleAll([
        batch.router?.close(),
        batch.instanceObserver?.close(),
        ...lines.map((l) => l.observer?.close()),
      ]);
    },
  };
  for (const [i, line] of lines.entries()) line.observer = await observe(i, 0);
  batch.instanceObserver = await system.observeBookingApi({
    inline: true,
    baseUrl: "http://" + at(PORTS.api) + "/api",
    candidateSha: current.candidateSha,
    port: 0,
  });
  batch.router = await listenBatchSwitch({
    instanceObserver: batch.instanceObserver,
    lines,
    events: current.events,
    key: current.workerEnv.VOICE_MEDIA_INTERNAL_KEY,
    apiPort: proxy,
    workerPort: PORTS.worker,
    returnPorts: lines.map((_, i) => returnPort(i)),
  });
}

// The native transport is the same isolated model substitute used for one
// call. Its loopback hello also identifies the admitted session. The switch
// consumes that field before talking to the existing booking peer.
const batchWorker = [
  'import {main} from "./dist/server.js";',
  'import {isolatedSessionTransport} from "/provider.mjs";',
  'import {composeNativeVoiceDuplexSessionFactory} from "./dist/dialogue/dialogue-provider-composition.js";',
  "await main({nativeVoiceDuplexSessionFactory:(sessionId,...args)=>",
  "composeNativeVoiceDuplexSessionFactory({transportFactory:isolatedSessionTransport(sessionId)})(sessionId,...args)});",
].join(" ");
async function stopApis(system, current, failed = false) {
  const extra = extraApis(current);
  const all = [...extra.map((_, i) => extraName(i)), "api_db"]
    .map((k) => current.containers.get(k))
    .filter((c) => c && (!failed || (!c.ended && c.pid !== undefined)));
  try {
    const status = await Promise.allSettled(all.map((c) => stopApi(system, c)));
    const bad = status.find((item) => item.status === "rejected");
    if (bad) throw bad.reason;
    if (!failed && all.length !== extra.length + 1)
      throw new Error("Missing API");
  } finally {
    await settleAll(
      extra.map(async (line) => line.run?.database.onModuleDestroy()),
    );
  }
}

async function startApi(
  system,
  current,
  { dbRunId, database, connectionString, ctx },
) {
  const deadline = system.now() + system.limits.apiStart;
  // An answer from another process could otherwise pass for this run's.
  for (const port of Object.values(PORTS)) await system.claimPort(port);
  const input = readBookingInput(
    system.environment,
    current.runNamespaceHash,
    current.candidateSha,
  );
  current.batch = readBookingBatch(
    system.environment,
    current.runNamespaceHash,
    current.candidateSha,
  );
  if (current.batch) {
    for (const { slot } of current.batch.lines) {
      await system.claimPort(extraPort(slot));
      await system.claimPort(returnPort(slot));
    }
  }
  if (input) await system.claimPort(BOOKING_API_PORT);
  const { seedVoiceAudioRun, VoicePolicyService } = system.loadProduct();
  const fixture = await seedVoiceAudioRun(
    { runId: dbRunId, database },
    recordingPolicy(current),
    {
      providerAccountId: ENDPOINT,
      ...(system.environment.VOICE_ISOLATED_CANDIDATE_SHA
        ? {
            isolatedDnis: bookingLine(
              system.environment.VOICE_ISOLATED_CANDIDATE_SHA,
            ),
          }
        : {}),
    },
  );
  if (fixture.providerAccountId !== ENDPOINT || !fixture.lineBindingId)
    throw new Error("Missing recording line");
  current.triggerFixture = fixture;
  const basicDnis = basicNumber(fixture.dnis);
  const line = await database.withTransaction((tx) =>
    new VoicePolicyService(undefined, database).upsertLineBindingDurable(tx, {
      providerAccountId: ENDPOINT,
      dnis: basicDnis,
      brandId: fixture.brandId,
      operatingProfileId: "ordinary_taxi",
      queueId: fixture.queueId,
    }),
  );
  if (!line.lineBindingId || line.lineBindingId === fixture.lineBindingId)
    throw new Error("Overlapping isolated lines");
  // The API finalizes this run's recordings through the same Worker that
  // admitted them. The environment is passed by name, never on the CLI.
  current.mediaKey = system.secret();
  const launch = async (stage, port, lineFixture, url) => {
    const environment = apiEnvironment(system, url, lineFixture);
    if (stage === "api_db" && !current.batch) {
      const crypto = system.loadProduct().loadContactCrypto?.();
      if (crypto)
        current.originalContact = originalContactFixture(crypto, environment);
    }
    const container = startContainer(system, current, {
      name: current.nameOf(stage),
      stage,
      image: current.settings.apiImage,
      environment: {
        ...environment,
        API_PORT: String(port),
        VOICE_BACKGROUND_RUNNER_ENABLED: "true",
        VOICE_BOOKING_RESULT_DELIVERY: "simulation",
        VOICE_MEDIA_WORKER_BASE_URL: `http://${at(current.batch && stage !== "api_db" ? returnPort(port - BOOKING_API_PORT) : PORTS.worker)}`,
        VOICE_MEDIA_INTERNAL_KEY: current.mediaKey,
      },
      options: [
        "--volume",
        `${current.settings.source}/asterisk/isolated/google-identity.mjs:/identity.mjs:ro`,
        "--volume",
        `${current.settings.source}/faults/isolated/api-preload.mjs:/geocode.mjs:ro`,
      ],
      command: [
        "node",
        "--import",
        "/identity.mjs",
        "--import",
        "/geocode.mjs",
        "dist/main.js",
      ],
    });
    // A failed spawn has no process ID. It shows as no answer below.
    container.on("error", () => {});
    for (;;) {
      const healthy = await apiAnswers(system, port);
      const stopped = container.ended || container.pid === undefined;
      if (healthy && !stopped && !ctx?.cancelled?.()) break;
      if (stopped || ctx?.cancelled?.() || system.now() >= deadline) {
        throw new Error("The API did not start");
      }
      await system.sleep(system.limits.poll);
    }
  };
  try {
    if (input) current.bookingPair = { input };
    const lines = extraApis(current);
    for (const line of lines) {
      line.run = await openBookingDatabase({
        input: line.input,
        environment: system.environment,
        ...system.loadProduct().loadDispatchDatabase(),
      });
    }
    await settleAll([
      launch("api_db", PORTS.api, fixture, connectionString),
      ...lines.map((line, i) =>
        launch(
          extraName(i),
          extraPort(i),
          line.input.fixture,
          line.run.connectionString,
        ),
      ),
    ]);
  } catch (error) {
    await stopApis(system, current, true);
    throw error;
  }
  return Object.freeze({
    baseUrl: `http://${at(PORTS.api)}/api`,
    bookingFixture:
      input?.fixture ??
      current.batch?.lines[0].input.fixture ??
      Object.freeze(fixture),
    fixture: Object.freeze({
      ...fixture,
      dnis: basicDnis,
      lineBindingId: line.lineBindingId,
    }),
  });
}

/** The checked package's bytes. verify_pbx.py checks every file in it. */
function checkedPackage(system, path) {
  const report = JSON.parse(
    system.commandSync("python3", ["-B", VERIFY_PBX, path], {
      timeout: system.limits.packageCheck,
    }),
  );
  const archive = readFileSync(path);
  if (digestBytes(archive) !== report.archive_sha256) {
    throw new Error("The PBX package changed after its check");
  }
  return archive;
}

function buildOf(runNamespaceHash) {
  return {
    runNamespaceHash,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
  };
}

/** The caller's recordings, held for the call driver. */
function loadCorpus() {
  const manifest = JSON.parse(readFileSync(CORPUS, "utf8"));
  const files = Object.fromEntries(
    manifest.utterances
      .flatMap(({ original, transcoded }) => [original, transcoded])
      .map(({ location }) => [
        location,
        readFileSync(new URL(location, `file://${CORPUS}`)),
      ]),
  );
  return { manifest, files };
}

/** Unpacks and configures the PBX in `stage`, which must not exist yet. */
function stagePbx(system, stage, archive, dnis, password, endpoint) {
  mkdirSync(stage, { mode: 0o700 });
  system.commandSync("tar", ["-xzf", "-", "-C", stage], {
    input: archive,
    timeout: system.limits.packageCheck,
  });
  // The one way that sip-ua-preflight/apply-config.mjs takes the password.
  process.env.VOICE_SPIKE_ARI_PASSWORD = password;
  try {
    prepareStaging(stage, { dnis });
    // The synthetic operator can ring only the loopback PJSUA2 seat.
    if (!/^[a-zA-Z0-9_]{1,64}$/u.test(endpoint)) throw Error("invalid_seat");
    writeFileSync(
      stage + "/etc/pjsip.conf",
      `
[${endpoint}]
type=aor
contact=sip:seat@127.0.0.1:15071

[${endpoint}]
type=endpoint
transport=spike-transport
context=sip-ua-spike
aors=${endpoint}
disallow=all
allow=ulaw
direct_media=no
media_encryption=no
media_address=127.0.0.1
bind_rtp_to_media_address=yes
`,
      { flag: "a" },
    );
    // As in faults/isolated, the synthetic trunk supplies the number for
    // scenario/ua_caller.py, whose SIP identity has no number.
    const path = stage + "/etc/extensions.conf";
    const multi = system.environment.VOICE_COMPOSE_LOCAL_CONCURRENT === "1";
    const prepareLines = (text) =>
      multi
        ? numberedDialplan(
            text,
            [0, 1, 2].map((i) =>
              batchLine(system.environment.VOICE_ISOLATED_CANDIDATE_SHA, i),
            ),
          )
        : text;

    writeFileSync(
      path,
      prepareLines(
        amendTemplate(
          readFileSync(path, "utf8"),
          "exten => media-spike,1,Stasis(media-spike," +
            dnis +
            ",${CALLERID(num)})",
          [
            "exten => media-spike/+886900000123,1,Stasis(media-spike," +
              basicNumber(dnis) +
              ",+886900000123)",
            " same => n,Hangup()",
            "exten => media-spike,1,Stasis(media-spike," +
              dnis +
              ",+886900000123)",
          ].join("\n"),
        ),
      ),
    );
  } finally {
    delete process.env.VOICE_SPIKE_ARI_PASSWORD;
  }
}

function pbxDriver(system, current, dnis) {
  const { settings } = current;
  const stage = `${settings.work}/pbx`;
  const name = current.nameOf("asterisk");
  const discard = () => rmSync(stage, { recursive: true, force: true });
  const libraries = ({ env }) =>
    Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);

  return createAsteriskDriver({
    stagingRoot: stage,
    clock: { now: system.now, sleep: system.sleep },
    commandTimeoutMs: system.limits.command,
    timingTestTimeoutMs: system.limits.command,
    stopGraceMs: system.limits.asteriskStopGrace,
    spawnProcess(binary, args, options) {
      if (existsSync(stage)) throw new Error("The PBX stage is in use");
      try {
        stagePbx(
          system,
          stage,
          current.archive,
          dnis,
          current.ariPassword,
          current.triggerFixture.agentEndpoint,
        );
        return startContainer(system, current, {
          name,
          stage: "asterisk",
          image: settings.pbxImage,
          options: [
            ...["--volume", `${settings.workSource}/pbx:${stage}`],
            ...["--workdir", options.cwd, ...libraries(options)],
          ],
          command: [binary, ...args],
          onGone: discard,
        });
      } catch (error) {
        discard();
        throw error;
      }
    },
    async runCommand(binary, args, options) {
      try {
        const { stdout, stderr } = await docker(
          system,
          ["exec", ...libraries(options), name, binary, ...args],
          { timeout: options.timeoutMs, signal: options.signal },
        );
        return { exitCode: 0, signal: null, stdout, stderr };
      } catch (error) {
        return {
          exitCode: typeof error.code === "number" ? error.code : null,
          signal: error.signal ?? null,
          stdout: "",
          stderr: "",
          timedOut: error.killed === true,
        };
      }
    },
  });
}

async function getJson(system, url, { headers, signal }) {
  const answer = await system.fetch(url, {
    headers,
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(system.limits.command),
    ]),
  });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.json();
}

/** What the Worker says about its event stream, and what the PBX registered. */
async function probeWorker(system, current, { ari, stasisApp, signal }) {
  const login = Buffer.from(`${APP}:${current.ariPassword}`).toString("base64");
  const [status, application] = await Promise.all([
    getJson(system, `http://${at(PORTS.worker)}/status`, { signal }),
    getJson(system, `${ari.httpBaseUrl}/ari/applications/${stasisApp}`, {
      headers: { authorization: `Basic ${login}` },
      signal,
    }),
  ]);
  return {
    ariSubscribed: status.pbx?.ariConnected === true,
    stasisApplication: application.name,
  };
}

// The rows that seedVoiceAudioRun and startApi write, by the keys they used.
const SEEDED_ROWS = Object.freeze({
  "core.tenants": ["tenant_id = $1", "tenantId"],
  "voice.resource_scope": ["scope_id = $1", "scopeId"],
  "voice.line_binding": ["brand_id = $1", "brandId"],
  "voice.route_profile": ["profile_id = $1", "routeProfileId"],
  "ops.service_area_boundaries": ["service_area_id = $1", "serviceAreaId"],
  "reg.phase1_registry_vehicles": ["vehicle_id = $1", "vehicleId"],
  "reg.phase1_registry_drivers": ["driver_id = $1", "driverId"],
  "reg.phase1_registry_supply_pairs": ["vehicle_id = $1", "vehicleId"],
  "reg.phase1_registry_contracts": ["vehicle_id = $1", "vehicleId"],
  "reg.phase1_registry_policies": ["vehicle_id = $1", "vehicleId"],
  "reg.phase1_registry_exclusivities": ["vehicle_id = $1", "vehicleId"],
  "ops.phase1_driver_locations": ["driver_id = $1", "driverId"],
  "ops.phase1_service_products": [
    "service_product_type IN ('taxi_realtime', 'taxi_reservation')",
  ],
  "ops.runtime_profile_service_product_policies": [
    "runtime_profile_code = 'ordinary_taxi' AND service_product_code IN ('taxi_realtime', 'taxi_reservation')",
  ],
  // The global voice kill switch.
  "admin.feature_flags": [
    "tenant_id IS NULL AND description LIKE '[' || $1 || ']%'",
    "brandId",
  ],
});

/**
 * The readers of resource-readback.mjs for one run. They ask Docker, the
 * processes in the run's containers and the run's database. They never see the
 * approved scope. Session fields are only due after SIP negotiation.
 */
function createReaders(system, current) {
  const inContainer = (stage, script, ...args) =>
    docker(
      system,
      // The stage's process is the only child of Docker's init.
      [
        ...["exec", current.nameOf(stage), "sh", "-euc"],
        `pid=$(cut -d " " -f 1 /proc/1/task/1/children); ${script}`,
        ...["sh", ...args],
      ],
    ).then(({ stdout }) => stdout);

  return {
    async inspectContainer(_resource, { stage }) {
      const inspect = async (kind, id) =>
        JSON.parse((await docker(system, [kind, "inspect", id])).stdout)[0];
      const container = await inspect("container", current.nameOf(stage));
      if (stage === "api_db") {
        await Promise.all(
          extraApis(current).map(async (_, i) => {
            const other = await inspect(
              "container",
              current.nameOf(extraName(i)),
            );
            if (
              !other.State.Running ||
              other.Image !== container.Image ||
              other.Config.Labels[RUN_NAMESPACE_LABEL] !==
                current.runNamespaceHash
            )
              throw new Error("Unbound booking API");
          }),
        );
      }
      const image = await inspect("image", container.Image);
      // The full entry quotes the environment. Pass on only what is read.
      return {
        container: {
          Image: container.Image,
          State: { Running: container.State.Running },
          Config: { Labels: container.Config.Labels ?? {} },
        },
        image: {
          Id: image.Id,
          Config: { Labels: image.Config.Labels ?? {} },
          // Docker also gives an image that no registry holds a digest.
          RepoDigests: (image.RepoDigests ?? []).filter((name) =>
            LOOPBACK_REGISTRY.test(name),
          ),
        },
      };
    },

    readFixture() {
      const bytes = readFileSync(FIXTURE);
      // evidence/format.mjs loaded the cases at the start of this process.
      if (digestBytes(bytes) !== fixtureSha256) {
        throw new Error("The fixture changed after it was loaded");
      }
      return bytes;
    },

    async readData({ database, api }) {
      const tables = {};
      for (const [table, [where, key]] of Object.entries(SEEDED_ROWS)) {
        const { rows } = await database.query(
          `SELECT * FROM ${table} WHERE ${where}`,
          key ? [api.fixture[key]] : [],
        );
        tables[table] = rows;
      }
      return tables;
    },

    async readPbxPackage() {
      const root = `${current.settings.work}/pbx`;
      const maps = await inContainer("asterisk", 'cat "/proc/$pid/maps"');
      const loadedFiles = {};
      for (const line of maps.split("\n")) {
        // address perms offset dev inode path
        const [, inode, path] =
          /^\S+ \S+ \S+ \S+ (\d+) +(\/.+)$/u.exec(line) ?? [];
        if (!path?.startsWith(`${root}/`)) continue;
        // A file that was replaced since it was loaded has another inode.
        if (String(statSync(path).ino) !== inode) {
          throw new Error("A loaded PBX file was replaced");
        }
        loadedFiles[path.slice(root.length + 1)] ??= readFileSync(path);
      }
      const manifest = "opt/drts-pbx/share/drts-build.json";
      return {
        loadedFiles,
        manifest: readFileSync(`${root}/${manifest}`),
        archive: current.archive,
        archivedManifest: system.commandSync("tar", ["-xzOf", "-", manifest], {
          input: current.archive,
          timeout: system.limits.packageCheck,
        }),
      };
    },

    readCorpus: () => current.corpus,
    readWorkerContent: (call) => call.content(),
    readAudioProfile: (call) => call.audioProfile(),
    readProvider: (call) => call.profile(),

    async readSettings(_resource, { stage }) {
      const pairs = (text) => text.split("\0").slice(0, -1);
      if (stage !== "asterisk") {
        const text = await inContainer(stage, 'cat "/proc/$pid/environ"');
        return Object.fromEntries(
          pairs(text).map((entry) => {
            const split = entry.indexOf("=");
            return [entry.slice(0, split), entry.slice(split + 1)];
          }),
        );
      }
      const args = pairs(await inContainer(stage, 'cat "/proc/$pid/cmdline"'));
      const directory = args[args.indexOf("-C") + 1].replace(/\/[^/]+$/u, "");
      const files = pairs(
        await inContainer(
          stage,
          'for file in "$1"/*; do printf "%s\\0" "${file##*/}"; cat "$file"; printf "\\0"; done',
          directory,
        ),
      );
      return Object.fromEntries(
        files.flatMap((name, index) =>
          index % 2 === 0 ? [[`etc/${name}`, files[index + 1]]] : [],
        ),
      );
    },
  };
}

/** What one run holds between its stages. */
function openRun(system, { runId, approvedScope }) {
  const current = {
    // The only value taken from the scope: the run puts it on what it starts.
    runNamespaceHash: approvedScope.runNamespaceHash,
    nameOf: (stage) => `drts-voice-e2e-${stage.replace("_", "-")}-${runId}`,
    // By stage, from the start of each one.
    containers: new Map(),
    settings: null,
    archive: null,
    corpus: null,
    ariPassword: null,
  };
  current.readback = createResourceReadback(createReaders(system, current));
  return current;
}

/**
 * Returns all four entries of `stageFactories`.
 * Every run gets its own containers, database, credentials and readers.
 */
export function createIsolatedStageFactories({
  system: replacements = {},
} = {}) {
  const system = { ...isolatedSystem, ...replacements };
  const runs = new Map();
  const forRun = (stageId, createFactory) => (input) => {
    if (!runs.has(input.runId)) runs.set(input.runId, openRun(system, input));
    const current = runs.get(input.runId);
    current.candidateSha = input.candidateSha;
    const stage = createFactory(current)(input);
    if (stageId === "provider") runs.delete(input.runId);
    async function closeRelay() {
      if (stageId === "worker") {
        try {
          await current.relay?.close();
        } finally {
          try {
            await current.observer?.close();
          } finally {
            const store = current.recordingStore;
            current.recordingStore = null;
            try {
              await store?.close();
            } finally {
              if (current.noticeDirectory) {
                rmSync(current.noticeDirectory, {
                  recursive: true,
                  force: true,
                });
                current.noticeDirectory = null;
              }
            }
          }
        }
      }
    }

    // ../run.mjs exits once it has reported, and with it the attempts to remove
    // a container. So a stage has not failed before its container is gone, or
    // before the failure says that it may still be there.
    async function removedOnFailure(work, waitMs) {
      try {
        return await work;
      } catch (error) {
        const container = current.containers.get(stageId);
        if (container && !container.ended) {
          container.kill("SIGKILL");
          if (!(await ended(system, container, waitMs))) {
            throw new ContainerNotRemovedError(stageId, error);
          }
        }
        throw error;
      }
    }
    return {
      ...stage,
      async acquireResource(ctx) {
        try {
          return await removedOnFailure(
            stage.acquireResource(ctx),
            system.limits.lateRemoval,
          );
        } catch (error) {
          await closeRelay();
          throw error;
        }
      },
      // Its limits already use up `releaseMs`, and its container was running.
      async releaseResource(resource, info) {
        try {
          await removedOnFailure(stage.releaseResource(resource, info), 0);
        } finally {
          await closeRelay();
        }
      },
    };
  };

  return {
    api_db: forRun("api_db", (current) =>
      createApiDbStageFactory({
        env() {
          current.settings = readSettings(system.environment);
          return system.environment;
        },
        withDatabase: (env, use) =>
          system.loadProduct().withVoiceAudioDatabase(env, use),
        startApi: (request) => startApi(system, current, request),
        stopApi: () => stopApis(system, current),
        observeResources: current.readback.api_db,
        timeoutMs: system.limits.apiDbStage,
      }),
    ),

    asterisk: forRun("asterisk", (current) =>
      createAsteriskStageFactory({
        ari: {
          httpBaseUrl: `http://${at(PORTS.ari)}`,
          wsBaseUrl: `ws://${at(RELAY)}`,
        },
        build({ runNamespaceHash }) {
          const { pbxPackage } = current.settings;
          current.archive = checkedPackage(system, pbxPackage);
          return buildOf(runNamespaceHash);
        },
        driver({ resources }) {
          current.ariPassword = system.secret();
          current.corpus = loadCorpus();
          const { bookingFixture } = resources.get("api_db").api;
          return pbxDriver(system, current, bookingFixture.dnis);
        },
        observeResources: current.readback.asterisk,
        timeoutMs: system.limits.asteriskStage,
        stopTimeoutMs: system.limits.asteriskStop,
      }),
    ),

    worker: forRun("worker", (current) =>
      createWorkerStageFactory({
        stasisApp: APP,
        ariUsername: APP,
        env: {
          NODE_ENV: "test",
          VOICE_MEDIA_PORT: String(PORTS.worker),
          VOICE_ISOLATED_IDENTITY_ORIGIN: IDENTITY,
          VOICE_NATIVE_ROUTE_ENABLED: "true",
          VOICE_NATIVE_PROVIDER: "openai_realtime",
          VOICE_NATIVE_REALTIME_API_KEY: "deterministic-double-no-provider",
          VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false",
          VOICE_PBX_CARRIER_ENDPOINT_NAME: ENDPOINT,
          VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
        },
        secrets: () => ({
          ariPassword: current.ariPassword,
          internalKey: current.mediaKey,
        }),
        async startWorker({ env }) {
          current.pbxInventory = async (signal) => {
            const login = Buffer.from(APP + ":" + current.ariPassword).toString(
              "base64",
            );
            const read = (path) =>
              getJson(
                system,
                env.VOICE_PBX_ARI_HTTP_BASE_URL + "/ari/" + path,
                { headers: { authorization: "Basic " + login }, signal },
              );
            const lists = await Promise.all([
              read("channels"),
              read("bridges"),
            ]);
            if (!lists.every(Array.isArray)) throw Error("unreadable_pbx");
            return { channels: lists[0].length, bridges: lists[1].length };
          };
          current.emptyPbx = async (signal) => {
            const inventory = await current.pbxInventory(signal);
            return inventory.channels === 0 && inventory.bridges === 0;
          };
          stageNotices(current);
          current.recordingStore = await system.startRecordingStore();
          const proxy = 18095;
          const primaryApi = env.VOICE_API_BASE_URL;
          current.useTriggerApi = async (signal) => {
            if (!(await current.emptyPbx(signal)) || current.batch)
              throw Error("active_trigger_line");
            if (!current.bookingPair) return;
            // Reopen the primary route after the B01 readback. Its operator,
            // database and recording line belong to the pinned main API.
            await current.observer.close();
            current.observer = await system.observeBookingApi({
              baseUrl: primaryApi,
              candidateSha: current.candidateSha,
              port: proxy,
            });
          };
          current.observer = await system.observeBookingApi({
            baseUrl: primaryApi,
            candidateSha: current.candidateSha,
            port: proxy,
          });
          env = {
            ...env,
            ...current.recordingStore.environment,
            VOICE_PBX_PAIRED_RECORDING: "true",
            VOICE_PBX_RECORDING_NOTICE_DIR: "/notice",
            VOICE_API_BASE_URL: "http://" + at(proxy) + "/api",
          };
          if (extraApis(current).length)
            current.useBookingApi = (signal) =>
              startRouting(system, current, proxy, signal);
          current.workerEnv = env;
          current.events = [];
          current.relay = await system.startAriRelay({
            port: RELAY,
            target: PORTS.ari,
            onGap: () => {
              current.gap = true;
            },
            onMediaText: () => {},
            onEvent: (text) => {
              try {
                const event = JSON.parse(text);
                current.events.push(event);
                current.triggerAri?.(text);
                for (const leg of current.batch?.router?.routes.slots ?? []) {
                  if (
                    leg.links &&
                    [leg.links.caller, leg.links.media].includes(
                      event.channel?.id,
                    )
                  )
                    leg.events.push(event);
                }
              } catch {
                current.gap = true;
              }
            },
          });
          const source = current.settings.source;
          return startContainer(system, current, {
            name: current.nameOf("worker"),
            stage: "worker",
            image: current.settings.workerImage,
            environment: env,
            options: [
              "--volume",
              `${source}/asterisk/isolated/google-identity.mjs:/identity.mjs:ro`,
              "--volume",
              `${source}/compose/provider-stage.mjs:/provider.mjs:ro`,
              "--volume",
              current.settings.workSource + "/notice:/notice:ro",
            ],
            command: [
              "node",
              "--import",
              "/identity.mjs",
              "--input-type=module",
              "--eval",
              current.batch
                ? batchWorker
                : 'import {main} from "./dist/server.js"; import {isolatedTransport} from "/provider.mjs"; await main({nativeVoiceTransportFactory:isolatedTransport});',
            ],
          });
        },
        probeReady: (request) => probeWorker(system, current, request),
        observeResources: current.readback.worker,
        timeoutMs: system.limits.workerStage,
      }),
    ),
    provider: forRun("provider", (current) =>
      createProviderStageFactory({
        open: (input) => openCall({ ...input, current, system, email: EMAIL }),
        observeResources: current.readback.provider,
      }),
    ),
  };
}
