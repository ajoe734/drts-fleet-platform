// VOICE-E2E-COMPOSE-001-DEV-27: isolated-wiring.mjs with the real stage
// factories, runtime, driver, staging, readback and harness. Docker, PostgreSQL,
// the HTTP answers and the PBX package are doubles, so nothing real is started.
// The real run is isolated-check.mjs.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, mock, test } from "node:test";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
} from "../evidence/format.mjs";
import { generateConfig } from "../sip-ua-preflight/config.mjs";
import {
  createIsolatedStageFactories,
  isolatedSystem,
  LIMITS,
  STAGE_LABEL,
} from "./isolated-wiring.mjs";
import { createLifecycleCancellation, runLifecycle } from "./lifecycle.mjs";
import {
  FIELD_STAGES,
  REVISION_LABEL,
  RUN_NAMESPACE_LABEL,
} from "./resource-readback.mjs";
import {
  createMonotonicScheduler,
  formatReport,
  REQUIRED_STAGE_IDS,
  runHarness,
} from "./run-harness.mjs";

const offline = () => assert.fail("unexpected network activity");
const socketGuard = mock.method(Socket.prototype, "connect", offline);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "voice-isolated-")));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

const STAGES = REQUIRED_STAGE_IDS.slice(0, 3);
const candidateSha = "ab".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`isolated-wiring:${label}`);
const DB_URL = "postgresql://postgres:db-password@127.0.0.1:5432/voice_audio_x";
const images = {
  api_db: `127.0.0.1:5000/drts-api@sha256:${id("api")}`,
  asterisk: "drts-voice-asterisk:local",
  worker: `127.0.0.1:5000/drts-voice-media-worker@sha256:${id("worker")}`,
};
const cliOutput = {
  ...Object.fromEntries(
    Object.entries(
      JSON.parse(
        readFileSync(
          new URL("../asterisk/cli-output-22.12.0.json", import.meta.url),
          "utf8",
        ),
      ),
    ).map(([command, lines]) => [command, lines.join("\n")]),
  ),
  // Cut down from what the 45-module package prints.
  "pjsip show transports": `
Transport:  <TransportId........>  <Type>  <cos>  <tos>  <BindAddress..................>
==========================================================================================

Transport:  spike-transport           udp      0      0  127.0.0.1:15060

Objects found: 1

`,
  "pjsip show endpoint spike-endpoint": `
 Endpoint:  <Endpoint/CID.....................................>  <State.....>  <Channels.>
==========================================================================================

 Endpoint:  spike-endpoint                                       Unavailable   0 of inf

 ParameterName                      : ParameterValue
 ===========================================================
 context                            : sip-ua-spike
 transport                          : spike-transport

`,
  "dialplan show sip-ua-spike": `[ Context 'sip-ua-spike' created by 'pbx_config' ]
  'media-spike' =>  1. Stasis(media-spike,886200000001)           [extensions.conf:2]

-= 1 extension (1 priority) in 1 context. =-
`,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let pids = 5000;

/**
 * The outside world of one run. `behaviour[stage]` changes what its container
 * does: `never` answers, `ignores` SIGTERM, is `deaf` to the first signals,
 * `exits` at once with that code, `lingers` after its client has ended, or
 * `missing` Docker client.
 */
function world(behaviour = {}, limits = {}) {
  const root = mkdtempSync(join(scratch, "run-"));
  for (const name of ["work", "logs"]) mkdirSync(join(root, name));
  writeFileSync(join(root, "pbx.tar.gz"), "archive bytes");
  const seen = {
    containers: new Map(),
    started: [],
    commands: [],
    events: [],
    secrets: [],
    ports: [],
    passwordDuringStaging: undefined,
  };
  const behaves = (stage, name) => behaviour[stage]?.[name];
  const silent = (stage) =>
    behaves(stage, "never") || behaves(stage, "exits") !== undefined;
  const stageUp = (stage) =>
    [...seen.containers.values()].some(
      (found) => found.stage === stage && !silent(stage),
    );

  function gone(name, code, signal = null) {
    const container = seen.containers.get(name);
    if (!container || container.ending) return;
    container.ending = true;
    seen.events.push(`${container.stage}:gone`);
    setImmediate(() => {
      if (!behaves(container.stage, "lingers")) seen.containers.delete(name);
      Object.assign(container.client, { exitCode: code, signalCode: signal });
      container.client.emit("exit", code, signal);
    });
  }

  function spawnClient(file, args, options) {
    assert.equal(file, "docker");
    const valuesOf = (flag) =>
      args.flatMap((value, index) => (args[index - 1] === flag ? [value] : []));
    const labels = Object.fromEntries(
      valuesOf("--label").map((label) => label.split("=")),
    );
    const stage = labels[STAGE_LABEL];
    const [name] = valuesOf("--name");
    const client = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
      pid: undefined,
    });
    seen.started.push({ stage, name, args, options });
    if (behaves(stage, "missing")) {
      setImmediate(() => client.emit("error", new Error("spawn ENOENT")));
      return client;
    }
    client.pid = pids++;
    seen.events.push(`${stage}:started`);
    seen.containers.set(name, {
      stage,
      labels,
      client,
      image: args.find((value) => value === images[stage]),
      env: Object.fromEntries(
        valuesOf("--env")
          .filter((key) => !key.includes("="))
          .map((key) => [key, options.env[key]]),
      ),
    });
    if (behaves(stage, "exits") !== undefined) {
      setImmediate(() => gone(name, behaves(stage, "exits")));
    }
    return client;
  }

  function inspect(kind, target) {
    if (kind === "container") {
      const { stage, labels, env } = seen.containers.get(target);
      return {
        Image: `sha256:${id(`${stage} image`)}`,
        State: { Running: behaves(stage, "stopped") !== true },
        Config: {
          Labels: { ...labels, ...behaves(stage, "labels") },
          Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
        },
      };
    }
    const stage = STAGES.find(
      (name) => target === `sha256:${id(`${name} image`)}`,
    );
    return {
      Id: target,
      Config: { Labels: { [REVISION_LABEL]: candidateSha } },
      RepoDigests: behaves(stage, "digests") ?? [
        `registry.example/api@sha256:${id("elsewhere")}`,
        images[stage],
      ],
    };
  }

  function exec(args) {
    const name = args.find((value) => seen.containers.has(value));
    const { stage, env } = seen.containers.get(name);
    const command = args.at(-1);
    if (Object.hasOwn(cliOutput, command)) {
      if (silent(stage)) throw new Error("not ready");
      return cliOutput[command];
    }
    const script = args[args.indexOf("-euc") + 1];
    if (script.includes("/environ")) {
      return Object.entries(env)
        .map(([key, value]) => `${key}=${value}\0`)
        .join("");
    }
    const pbx = join(root, "work/pbx");
    if (script.includes("/cmdline")) {
      return `asterisk\0-f\0-C\0${pbx}/etc/asterisk.conf\0`;
    }
    if (script.includes("/maps")) {
      const daemon = `${pbx}/opt/drts-pbx/sbin/asterisk`;
      const { ino } = statSync(daemon);
      const inode = behaves(stage, "replaced") ? ino + 1 : ino;
      return `7f00-7f01 r-xp 00000000 08:01 ${inode} ${daemon}\n7f02-7f03 rw-p 00000000 00:00 0 \n`;
    }
    return readdirSync(args.at(-1))
      .map(
        (file) => `${file}\0${readFileSync(join(args.at(-1), file), "utf8")}\0`,
      )
      .join("");
  }

  const database = {
    async query(sql) {
      if (behaviour.database?.fails)
        throw new Error(`no answer from ${DB_URL}`);
      if (sql.includes("schema_migrations")) {
        return { rows: [{ version: "V0001" }, { version: "V0152" }] };
      }
      return { rows: [{ row: behaviour.database?.row ?? 1 }] };
    },
    withTransaction: (use) => use("transaction"),
  };
  const fixture = {
    dnis: "886200000001",
    brandId: "brand",
    queueId: "queue",
    routeProfileId: "profile",
    routeProfileVersion: 1,
    agentId: "agent",
    agentEndpoint: "agent_endpoint",
  };
  const product = {
    async withVoiceAudioDatabase(env, use) {
      assert.equal(env.VOICE_AUDIO_HOSTED_PG, "1");
      seen.events.push("database:created");
      try {
        return await use({
          runId: "0a0a0a0a-1111-4222-8333-444444444444",
          database,
          connectionString: DB_URL,
          schema: { migrationSha256: id("migration") },
        });
      } finally {
        // As postgres-run.ts: a client that is still connected keeps it.
        assert.ok(
          ![...seen.containers.values()].some(
            ({ stage }) => stage === "api_db",
          ),
        );
        seen.events.push("database:dropped");
      }
    },
    seedVoiceAudioRun: async () => fixture,
    VoicePolicyService: class {
      async upsertLineBindingDurable(tx, binding) {
        assert.equal(tx, "transaction");
        assert.equal(binding.providerAccountId, "spike-endpoint");
      }
    },
  };

  const system = {
    limits: Object.freeze({
      ...LIMITS,
      poll: 2,
      apiStart: 500,
      apiStopGrace: 100,
      asteriskStopGrace: 100,
      asteriskStop: 500,
      ...limits,
    }),
    environment: {
      VOICE_AUDIO_HOSTED_PG: "1",
      VOICE_COMPOSE_API_IMAGE: images.api_db,
      VOICE_COMPOSE_WORKER_IMAGE: images.worker,
      VOICE_COMPOSE_PBX_IMAGE: images.asterisk,
      VOICE_COMPOSE_PBX_PACKAGE: join(root, "pbx.tar.gz"),
      VOICE_COMPOSE_NETWORK: "container:runner",
      VOICE_COMPOSE_WORK: join(root, "work"),
      VOICE_COMPOSE_WORK_SOURCE: "/on-the-host/work",
      VOICE_COMPOSE_LOGS: join(root, "logs"),
    },
    spawn: spawnClient,
    async command(file, args) {
      assert.equal(file, "docker");
      seen.commands.push([file, ...args]);
      const [verb, second] = args;
      if (verb === "exec") return { stdout: exec(args), stderr: "" };
      if (second === "ls") {
        const name = args.at(-1).slice("name=^/".length, -1);
        return { stdout: seen.containers.has(name) ? "id\n" : "" };
      }
      if (second === "inspect") {
        return { stdout: JSON.stringify([inspect(verb, args.at(-1))]) };
      }
      const container = seen.containers.get(args.at(-1));
      if (!container) throw new Error("No such container");
      if (behaves(container.stage, "deaf") > 0) {
        behaviour[container.stage].deaf -= 1;
        throw new Error("Container is not running");
      }
      if (verb === "rm") {
        if (container.ending) seen.containers.delete(args.at(-1));
        gone(args.at(-1), 137);
      } else if (!behaves(container.stage, "ignores")) {
        assert.deepEqual(args.slice(0, 3), ["kill", "--signal", "SIGTERM"]);
        gone(args.at(-1), 0);
      }
      return { stdout: "" };
    },
    commandSync(file, args, { input } = {}) {
      seen.commands.push([file, ...args]);
      if (file === "python3") {
        if (behaviour.package?.refused) throw new Error("PBX package refused");
        return JSON.stringify({
          archive_sha256: behaviour.package?.changed
            ? id("what was checked")
            : digestBytes(readFileSync(args.at(-1))),
        });
      }
      assert.equal(file, "tar");
      assert.equal(String(input), "archive bytes");
      if (args[0] === "-xzOf") return Buffer.from(manifest);
      const stage = args.at(-1);
      const { requiredFiles, libraryLinks } = generateConfig(stage);
      for (const path of [
        ...requiredFiles,
        "opt/drts-pbx/share/drts-build.json",
      ]) {
        mkdirSync(dirname(join(stage, path)), { recursive: true });
        writeFileSync(
          join(stage, path),
          path.endsWith(".json") ? manifest : path,
          {
            mode: 0o755,
          },
        );
      }
      for (const [path, target] of Object.entries(libraryLinks)) {
        symlinkSync(target, join(stage, path));
      }
      return "";
    },
    async fetch(url, { headers, signal }) {
      signal.throwIfAborted();
      const { port, pathname } = new URL(url);
      const answer = (stage, body) => {
        if (!stageUp(stage)) throw new Error("ECONNREFUSED");
        return new Response(JSON.stringify(body));
      };
      if (port === "18080") return answer("api_db", {});
      if (port === "18091")
        return answer("worker", { pbx: { ariConnected: true } });
      assert.equal(pathname, "/ari/applications/media-spike");
      const [, password] = Buffer.from(headers.authorization.slice(6), "base64")
        .toString()
        .split(":");
      const ari = readFileSync(join(root, "work/pbx/etc/ari.conf"), "utf8");
      assert.ok(ari.includes(`password=${password}`));
      return answer("asterisk", { name: "media-spike" });
    },
    secret(encoding) {
      const value = isolatedSystem.secret(encoding);
      seen.secrets.push(value);
      return value;
    },
    async claimPort(port) {
      seen.ports.push(port);
      if (behaviour.busyPort === port) throw new Error("EADDRINUSE");
    },
    loadProduct: () => product,
  };
  return { root, seen, system, gone, work: join(root, "work") };
}

const daemon = "opt/drts-pbx/sbin/asterisk";
const manifest = JSON.stringify({
  elf: [{ file: daemon, sha256: digestBytes(daemon) }],
});

const makeScope = (changes = {}) => ({
  candidateSha,
  candidateIdHash: id("candidate"),
  apiImageDigest: images.api_db.split("@")[1],
  workerImageDigest: images.worker.split("@")[1],
  pbxPackageDigest: `sha256:${digestBytes("archive bytes")}`,
  pbxModuleManifest: artifactRef(digestBytes(manifest)),
  schemaVersion: "0152",
  migrationSha256: id("migration"),
  fixtureSha256,
  dataSha256: id("data"),
  configSha256: id("config"),
  corpusSha256: id("corpus"),
  promptSha256: id("prompt"),
  toolSchemaSha256: id("tools"),
  environment: "isolated_hosted",
  runNamespaceHash: id(`namespace ${pids}`),
  evidenceClass: DETERMINISTIC,
  provider: "deterministic",
  model: "scripted",
  region: "offline",
  protocol: "v1",
  profile,
  audioProfile: {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: 20,
  },
  costCeilingUsdMicros: 0,
  ...changes,
});

let runs = 0;
/** Acquires and releases the three stages without the formal comparison. */
async function runStages(
  outside,
  { scope = makeScope(), whileReady, cancelIn, stageMs = {} } = {},
) {
  const factories = createIsolatedStageFactories({ system: outside.system });
  const runId = `run-${++runs}`;
  const cancellation = createLifecycleCancellation();
  const held = new Map();
  const observed = {};
  const calls = [];
  const stages = STAGES.map((stageId) => {
    const stage = factories[stageId]({
      runId,
      candidateSha,
      profile,
      approvedScope: scope,
    });
    return {
      id: stageId,
      timeoutMs: stageMs[stageId] ?? stage.timeoutMs,
      async acquire(ctx) {
        calls.push(`acquire ${stageId}`);
        const context = { ...ctx, resources: new Map(held) };
        if (cancelIn === stageId) {
          setTimeout(() => cancellation.cancel("operator_stop"), 30);
        }
        const resource = await stage.acquireResource(context);
        held.set(stageId, resource);
        observed[stageId] = await stage.observeResources(resource, context);
        return resource;
      },
      release(resource, info) {
        calls.push(`release ${stageId}`);
        return stage.releaseResource(resource, info);
      },
    };
  });
  assert.deepEqual(outside.seen.events, []);
  const result = await runLifecycle({
    runId,
    stages,
    scheduler: createMonotonicScheduler(),
    overallTimeoutMs: 20_000,
    cancellation,
  });
  await whileReady?.(held);
  const cleanup = result.dispose ? await result.dispose() : result.cleanup;
  return { ...result, cleanup, observed, calls, held };
}

/** No container, database or staged PBX may be left, whatever happened. */
function assertNothingLeft({ seen, work }) {
  assert.deepEqual([...seen.containers.keys()], []);
  assert.deepEqual(readdirSync(work), []);
  const count = (event) => seen.events.filter((name) => name === event).length;
  assert.equal(count("database:created"), count("database:dropped"));
  for (const stage of STAGES) {
    assert.equal(count(`${stage}:started`), count(`${stage}:gone`), stage);
  }
  assert.equal(process.env.VOICE_SPIKE_ARI_PASSWORD, undefined);
}
const released = (...stages) =>
  stages.map((stageId) => ({ id: stageId, status: "released" }));
const statusesOf = (reports) =>
  reports.map(({ id: stageId, status }) => ({ id: stageId, status }));

afterEach(() => assert.equal(process.env.VOICE_SPIKE_ARI_PASSWORD, undefined));

// ---------------------------------------------------------------------------
// Before a start
// ---------------------------------------------------------------------------

test("creating and calling the factories touches nothing outside", () => {
  const refuse = () => assert.fail("touched the outside");
  const system = Object.fromEntries(
    Object.keys(isolatedSystem).map((name) => [name, refuse]),
  );
  const factories = createIsolatedStageFactories({
    system: { ...system, limits: LIMITS },
  });
  assert.deepEqual(Object.keys(factories), STAGES);
  for (const stageId of STAGES) {
    const stage = factories[stageId]({
      runId: "untouched",
      candidateSha,
      profile,
      approvedScope: makeScope(),
    });
    assert.equal(typeof stage.acquireResource, "function");
  }
});

const digestRef = (host) => `${host}/drts-api@sha256:${id("api")}`;
const badSettings = [
  ...[
    "API_IMAGE",
    "WORKER_IMAGE",
    "PBX_IMAGE",
    "PBX_PACKAGE",
    "NETWORK",
    "WORK",
    "LOGS",
  ].map((name) => [`no ${name}`, { [`VOICE_COMPOSE_${name}`]: "" }]),
  ["a tag", { VOICE_COMPOSE_API_IMAGE: "127.0.0.1:5000/drts-api:latest" }],
  ["another host", { VOICE_COMPOSE_API_IMAGE: digestRef("ghcr.io/drts") }],
  [
    "a host that only starts like loopback",
    { VOICE_COMPOSE_WORKER_IMAGE: digestRef("127.0.0.1.example:5000") },
  ],
  // The Worker listens on every interface of its network.
  ["the host's network", { VOICE_COMPOSE_NETWORK: "host" }],
  ["a bridge network", { VOICE_COMPOSE_NETWORK: "bridge" }],
];
for (const [name, changes] of badSettings) {
  test(`settings with ${name} are refused before a database exists`, async () => {
    const outside = world();
    Object.assign(outside.system.environment, changes);
    const result = await runStages(outside);
    assert.equal(result.firstFailure.error.code, "api_db_env_failed");
    assert.deepEqual(outside.seen.events, []);
    assert.deepEqual(outside.seen.commands, []);
  });
}

test("a port that is already in use fails the start and drops the database", async () => {
  const outside = world({ busyPort: 18088 });
  const result = await runStages(outside);
  assert.equal(result.firstFailure.error.code, "api_db_start_api_failed");
  assert.deepEqual(outside.seen.started, []);
  assert.deepEqual(outside.seen.events, [
    "database:created",
    "database:dropped",
  ]);
});

// ---------------------------------------------------------------------------
// One good run
// ---------------------------------------------------------------------------

test("the three stages start, are read and are released once each", async () => {
  const outside = world();
  const scope = makeScope();
  const result = await runStages(outside, { scope });
  assert.equal(
    result.status,
    "ready",
    String(result.firstFailure?.error?.reason),
  );
  assert.deepEqual(result.calls, [
    ...STAGES.map((stageId) => `acquire ${stageId}`),
    ...STAGES.toReversed().map((stageId) => `release ${stageId}`),
  ]);
  assert.deepEqual(result.cleanup, released(...STAGES.toReversed()));
  assert.deepEqual(outside.seen.events, [
    "database:created",
    ...STAGES.map((stageId) => `${stageId}:started`),
    ...STAGES.toReversed().map((stageId) => `${stageId}:gone`),
    "database:dropped",
  ]);
  assertNothingLeft(outside);

  const { started } = outside.seen;
  assert.deepEqual(outside.seen.ports, [18080, 18088, 18091]);
  assert.deepEqual(
    started.map(({ stage }) => stage),
    STAGES,
  );
  for (const { stage, name, args, options } of started) {
    const has = (...pair) =>
      args.some(
        (value, index) => value === pair[0] && args[index + 1] === pair[1],
      );
    assert.ok(
      has("--label", `${RUN_NAMESPACE_LABEL}=${scope.runNamespaceHash}`),
    );
    assert.ok(has("--network", "container:runner"));
    assert.ok(has("--pull", "never"));
    assert.ok(has("--cap-drop", "ALL"));
    assert.ok(args.includes("--rm") && args.includes("--read-only"));
    assert.ok(args.includes(images[stage]));
    assert.ok(
      !args.some((value) => /^(?:-p|--publish|--privileged)/u.test(value)),
    );
    assert.equal(options.detached, true);
    assert.equal(
      statSync(join(outside.root, "logs", `${name}.log`)).mode & 0o777,
      0o600,
    );
  }
  // Docker finds the staged PBX under its own path of the work directory.
  assert.ok(
    started[1].args.includes(`/on-the-host/work/pbx:${outside.work}/pbx`),
  );
});

test("no command line, resource or observation holds a secret", async () => {
  const outside = world();
  const { held, observed } = await runStages(outside);
  const { secrets, started, commands } = outside.seen;
  assert.equal(secrets.length, 5);
  assert.equal(started[0].options.env.DATABASE_URL, DB_URL);
  const visible = JSON.stringify([
    started.map(({ args }) => args),
    commands,
    [...held.values()].map((resource) => ({ ...resource, database: null })),
    observed,
  ]);
  for (const secret of [...secrets, DB_URL, "db-password"]) {
    assert.ok(!visible.includes(secret));
  }
});

// ---------------------------------------------------------------------------
// The readers
// ---------------------------------------------------------------------------

const WITHOUT_SOURCE = ["audioProfile", "promptSha256", "toolSchemaSha256"];
const readableAt = (stageId) =>
  Object.keys(FIELD_STAGES).filter(
    (field) =>
      STAGES.indexOf(FIELD_STAGES[field]) >= 0 &&
      STAGES.indexOf(FIELD_STAGES[field]) <= STAGES.indexOf(stageId) &&
      !WITHOUT_SOURCE.includes(field),
  );

test("each stage reads its fields, and the three without a source stay out", async () => {
  const { observed } = await runStages(world());
  for (const stageId of STAGES) {
    // `migrationSha256` comes from the resource itself.
    assert.deepEqual(
      Object.keys(observed[stageId]).sort(),
      readableAt(stageId).sort(),
      stageId,
    );
  }
  const expected = makeScope();
  for (const field of [
    "candidateSha",
    "apiImageDigest",
    "workerImageDigest",
    "pbxPackageDigest",
    "pbxModuleManifest",
    "schemaVersion",
    "migrationSha256",
    "fixtureSha256",
  ]) {
    assert.deepEqual(observed.worker[field], expected[field], field);
  }
});

test("the readers do not take a value from the approved scope", async () => {
  const first = await runStages(world());
  const image = (field) => `sha256:${id(`other ${field}`)}`;
  const hash = (field) => id(`other ${field}`);
  const second = await runStages(world(), {
    scope: makeScope({
      candidateSha: "cd".repeat(20),
      apiImageDigest: image("api"),
      workerImageDigest: image("worker"),
      pbxPackageDigest: image("pbx"),
      pbxModuleManifest: artifactRef(hash("manifest")),
      schemaVersion: "9999",
      migrationSha256: hash("migration"),
      dataSha256: hash("data"),
      configSha256: hash("config"),
      corpusSha256: hash("corpus"),
      promptSha256: hash("prompt"),
      toolSchemaSha256: hash("tools"),
    }),
  });
  assert.deepEqual([first.status, second.status], ["ready", "ready"]);
  for (const { observed } of [first, second]) {
    for (const stageId of STAGES) {
      // A run puts its own namespace on what it starts. The settings name the
      // work directory, which is a new one for every test.
      delete observed[stageId].runNamespaceHash;
      delete observed[stageId].configSha256;
    }
  }
  assert.deepEqual(second.observed, first.observed);
});

const changedSources = [
  [
    "another label",
    { api_db: { labels: { [RUN_NAMESPACE_LABEL]: id("x") } } },
    "runNamespaceHash",
  ],
  [
    "another image",
    { api_db: { digests: [`127.0.0.1:5000/drts-api@sha256:${id("x")}`] } },
    "apiImageDigest",
  ],
  ["other rows", { database: { row: 2 } }, "dataSha256"],
];
for (const [name, behaviour, field] of changedSources) {
  test(`${name} in the running parts changes ${field}`, async () => {
    const before = await runStages(world());
    const changed = await runStages(world(behaviour));
    assert.deepEqual([before.status, changed.status], ["ready", "ready"]);
    assert.ok(changed.observed.api_db[field]);
    assert.notEqual(
      changed.observed.api_db[field],
      before.observed.api_db[field],
    );
  });
}

const unreadable = [
  [
    "an image that no loopback registry holds",
    { api_db: { digests: [`registry.example/api@sha256:${id("api")}`] } },
    "api_db",
    ["apiImageDigest"],
  ],
  [
    "a container that does not run",
    { api_db: { stopped: true } },
    "api_db",
    ["runNamespaceHash", "candidateSha", "apiImageDigest"],
  ],
  [
    "a database that does not answer",
    { database: { fails: true } },
    "api_db",
    ["schemaVersion", "dataSha256"],
  ],
  [
    "a PBX file that was replaced after the start",
    { asterisk: { replaced: true } },
    "asterisk",
    ["pbxPackageDigest", "pbxModuleManifest"],
  ],
];
for (const [name, behaviour, stageId, fields] of unreadable) {
  test(`${name} leaves ${fields.join(", ")} missing`, async () => {
    const { observed } = await runStages(world(behaviour));
    assert.deepEqual(
      readableAt(stageId).filter(
        (field) => !Object.hasOwn(observed[stageId], field),
      ),
      Object.keys(FIELD_STAGES).filter((field) => fields.includes(field)),
    );
  });
}

// ---------------------------------------------------------------------------
// Cleanup after a cancellation, a timeout and a failed start
// ---------------------------------------------------------------------------

const limitOf = {
  api_db: "apiStart",
  asterisk: "asteriskStage",
  worker: "workerStage",
};
for (const [index, stageId] of STAGES.entries()) {
  const earlier = STAGES.slice(0, index).toReversed();

  test(`cancelling while ${stageId} starts leaves nothing behind`, async () => {
    const outside = world({ [stageId]: { never: true } }, { apiStart: 15_000 });
    const began = performance.now();
    const result = await runStages(outside, { cancelIn: stageId });
    assert.ok(performance.now() - began < 10_000, "waited for its own limit");
    assert.equal(result.status, "cancelled");
    assert.equal(result.firstFailure.stageId, stageId);
    assert.equal(result.firstFailure.reason, "operator_stop");
    assert.deepEqual(result.cleanup, released(...earlier));
    // It had not handed over a resource, so there is none to release.
    assert.deepEqual(statusesOf(result.lateArrivals), [
      { id: stageId, status: "late_failed" },
    ]);
    assert.ok(outside.seen.events.includes(`${stageId}:started`));
    assertNothingLeft(outside);
  });

  test(`${stageId} running past its own limit leaves nothing behind`, async () => {
    const outside = world(
      { [stageId]: { never: true } },
      { [limitOf[stageId]]: 150 },
    );
    const result = await runStages(outside);
    assert.equal(result.status, "failed");
    assert.equal(result.firstFailure.stageId, stageId);
    assert.deepEqual(result.cleanup, released(...earlier));
    assertNothingLeft(outside);
  });

  test(`${stageId} arriving after the stage's deadline is released once`, async () => {
    const outside = world();
    const late = outside.system.fetch;
    const docker = outside.system.command;
    // Every answer is slow, so the stage is ready only after its deadline.
    const slow =
      (call) =>
      async (...args) => {
        if (outside.seen.started.at(-1)?.stage === stageId) await sleep(20);
        return call(...args);
      };
    Object.assign(outside.system, { fetch: slow(late), command: slow(docker) });
    const result = await runStages(outside, { stageMs: { [stageId]: 10 } });
    assert.equal(result.firstFailure.stageId, stageId);
    assert.equal(result.firstFailure.reason, "stage_deadline_elapsed");
    assert.deepEqual(statusesOf(result.lateArrivals), [
      { id: stageId, status: "late_released" },
    ]);
    assert.equal(
      result.calls.filter((call) => call === `release ${stageId}`).length,
      1,
    );
    assertNothingLeft(outside);
  });

  for (const [name, behaviour] of [
    ["exits at once", { exits: 1 }],
    ["cannot be started by Docker", { missing: true }],
  ]) {
    test(`${stageId} that ${name} fails the run and leaves nothing behind`, async () => {
      const outside = world({ [stageId]: behaviour });
      const result = await runStages(outside);
      assert.equal(result.status, "failed");
      assert.equal(result.firstFailure.stageId, stageId);
      assert.equal(result.firstFailure.reason, "acquire_rejected");
      assert.deepEqual(result.cleanup, released(...earlier));
      assertNothingLeft(outside);
    });
  }

  test(`${stageId} still being there after its client ended is removed and reported`, async () => {
    const outside = world({ [stageId]: { lingers: true } });
    const result = await runStages(outside);
    assert.equal(result.status, "ready");
    // It counts as killed, and not as a clean stop. The PBX may end by a signal.
    const failed = result.cleanup.filter(({ status }) => status !== "released");
    assert.deepEqual(
      failed.map(({ id: found }) => found),
      stageId === "asterisk" ? [] : [stageId],
    );
    assert.deepEqual([...outside.seen.containers.keys()], []);
    assert.deepEqual(readdirSync(outside.work), []);
  });
}

for (const stageId of ["api_db", "asterisk"]) {
  test(`${stageId} that ignores SIGTERM is removed`, async () => {
    const outside = world({ [stageId]: { ignores: true } });
    const result = await runStages(outside);
    assert.equal(result.status, "ready");
    const report = result.cleanup.find(({ id: found }) => found === stageId);
    assert.equal(
      report.status,
      stageId === "api_db" ? "release_failed" : "released",
    );
    assertNothingLeft(outside);
  });
}

for (const flaw of ["refused", "changed"]) {
  test(`a PBX package that was ${flaw} by or after its check starts no PBX`, async () => {
    const outside = world({ package: { [flaw]: true } });
    const result = await runStages(outside);
    assert.equal(result.firstFailure.error.code, "asterisk_driver_init_failed");
    assert.deepEqual(result.cleanup, released("api_db"));
    assert.ok(!outside.seen.events.includes("asterisk:started"));
    assertNothingLeft(outside);
  });
}

test("a signal is repeated until Docker takes it", async () => {
  // Docker refuses it, for example, while the container is still being created.
  const outside = world(
    Object.fromEntries(STAGES.map((stageId) => [stageId, { deaf: 3 }])),
    { apiStopGrace: 5_000, asteriskStopGrace: 5_000, asteriskStop: 6_000 },
  );
  const result = await runStages(outside);
  assert.deepEqual(result.cleanup, released(...STAGES.toReversed()));
  assertNothingLeft(outside);
});

test("an API that ended on its own is not a clean release", async () => {
  const outside = world();
  const result = await runStages(outside, {
    whileReady() {
      const [name] = outside.seen.containers.keys();
      outside.gone(name, 0);
      return sleep(20);
    },
  });
  assert.deepEqual(statusesOf(result.cleanup), [
    ...released("worker", "asterisk"),
    { id: "api_db", status: "release_failed" },
  ]);
  assertNothingLeft(outside);
});

test("a stage directory of another run is neither used nor removed", async () => {
  const outside = world();
  mkdirSync(join(outside.work, "pbx"));
  const result = await runStages(outside);
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.deepEqual(result.cleanup, released("api_db"));
  assert.ok(existsSync(join(outside.work, "pbx")));
  assert.ok(!outside.seen.events.includes("asterisk:started"));
});

// ---------------------------------------------------------------------------
// The formal comparison
// ---------------------------------------------------------------------------

async function runFormal(outside, scope) {
  const reached = [];
  const result = await runHarness({
    runId: `formal-${++runs}`,
    request: { candidateSha, profile },
    control: { event: "pull_request", candidateSha, checkoutSha: candidateSha },
    approvedScope: scope,
    stageFactories: {
      ...createIsolatedStageFactories({ system: outside.system }),
      provider: () => ({
        timeoutMs: 1000,
        acquireResource: async () => reached.push("provider"),
        observeResources: async () => ({}),
        releaseResource: async () => {},
      }),
    },
    driveCall: async () => {
      reached.push("call");
      return { status: "passed" };
    },
    timeouts: { acquireMs: 5000, callMs: 1000, drainMs: 50, releaseMs: 1000 },
  });
  return { result, reached };
}

test("with every other field equal the comparison stops at audioProfile", async () => {
  const { observed } = await runStages(world());
  const { dataSha256, corpusSha256 } = observed.asterisk;
  const outside = world();
  const { result, reached } = await runFormal(
    outside,
    makeScope({ dataSha256, corpusSha256 }),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.firstFailure.stageId, "asterisk");
  assert.equal(result.firstFailure.error.reason, "audioProfile_missing");
  assert.deepEqual(
    result.stages.map(({ status }) => status),
    ["acquired", "failed", "skipped", "skipped"],
  );
  assert.deepEqual(reached, []);
  assert.deepEqual([result.liveAuthorized, result.livePasses], [false, 0]);
  assertNothingLeft(outside);
  const report = formatReport(result);
  for (const secret of [...outside.seen.secrets, DB_URL, "db-password"]) {
    assert.ok(!report.includes(secret));
  }
});

test("a different value stops the comparison at api_db", async () => {
  const outside = world();
  const { result, reached } = await runFormal(outside, makeScope());
  assert.equal(result.firstFailure.stageId, "api_db");
  assert.equal(result.firstFailure.error.reason, "dataSha256_mismatch");
  assert.deepEqual(reached, []);
  assertNothingLeft(outside);
});
