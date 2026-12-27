// VOICE-E2E-COMPOSE-001-DEV-25: offline tests for `resource-readback.mjs`. The
// running resources are plain objects in a `world`. Drift is made in the world,
// never in the readback's result, and the approved scope is worked out here
// without calling the module. The stages, `runHarness`, `runLifecycle` and the
// `api_db`, `asterisk` and `worker` factories are the formal ones. No database,
// PBX, Worker, provider, Docker or network is used.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { after, describe, it, mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { inspect } from "node:util";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  manifestSha256,
} from "../evidence/format.mjs";
import { createApiDbStageFactory } from "./api-db-stage.mjs";
import { createAsteriskStageFactory } from "./asterisk-stage.mjs";
import {
  createLifecycleCancellation,
  createManualScheduler,
  runLifecycle,
} from "./lifecycle.mjs";
import { createProviderStageFactory } from "./provider-stage.mjs";
import {
  compareResourcePins,
  createPinnedResourceStage,
  RESOURCE_PIN_FIELDS,
} from "./resource-pins.mjs";
import {
  createResourceReadback,
  FIELD_STAGES,
  REVISION_LABEL,
  RUN_NAMESPACE_LABEL,
} from "./resource-readback.mjs";
import {
  formatReport,
  REQUIRED_STAGE_IDS,
  runHarness,
} from "./run-harness.mjs";
import { createWorkerStageFactory } from "./worker-stage.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
  mock.restoreAll();
});

// In the order in which `compareResourcePins` looks for the first problem.
const PINNED_FIELDS = Object.freeze([
  "runNamespaceHash",
  ...RESOURCE_PIN_FIELDS,
  "pbxModuleManifest",
  "audioProfile",
]);
const candidateSha = "ab".repeat(20);
const otherSha = "cd".repeat(20);
const profile = "D1_contract_unit";
const id = (label) => digestBytes(`resource-readback-fixture:${label}`);
const repoFile = (path) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url));

const PROMPT = "Synthetic system prompt.\nAsk before you book.";
const DB_PASSWORD = "hunter2-db";
const SECRETS = [DB_PASSWORD, "hunter2", "tok_very_secret", PROMPT];
const boom = () => {
  throw new Error(`boom postgresql://voice:${DB_PASSWORD}@db ${SECRETS}`);
};

const CORPUS = JSON.parse(
  repoFile("tests/fixtures/voice-audio-e2e/manifest.json"),
);
const CORPUS_FILES = Object.fromEntries(
  CORPUS.utterances
    .flatMap(({ original, transcoded }) => [original, transcoded])
    .map(({ location }) => [
      location,
      repoFile(`tests/fixtures/voice-audio-e2e/${location}`),
    ]),
);

const DAEMON = "opt/drts-pbx/sbin/asterisk";
const MODULE = "opt/drts-pbx/lib/asterisk/modules/res_srtp.so";
const pbxFiles = () => ({
  [DAEMON]: Buffer.from("daemon"),
  [MODULE]: Buffer.from("module"),
});
const PBX_MANIFEST = JSON.stringify({
  elf: Object.entries(pbxFiles()).map(([file, bytes]) => ({
    file,
    sha256: digestBytes(bytes),
    external: false,
  })),
});

const TOOL = {
  name: "get_service_area",
  description: "Looks up one service area",
  parameters: { type: "object", properties: { areaCode: { type: "string" } } },
};
const AUDIO = {
  codec: "PCMU",
  sampleRateHz: 8000,
  channels: 1,
  packetizationMs: 20,
};

const RUN_ID = "1a2b3c4d-1111-4222-8333-444455556666";
const OTHER_RUN_ID = "9f8e7d6c-9999-4aaa-8bbb-ccccddddeeee";

function container(name, { namespace, revision = candidateSha }) {
  const Image = `sha256:${id(`${name}-config`)}`;
  return {
    container: {
      Image,
      State: { Running: true },
      Config: { Labels: { [RUN_NAMESPACE_LABEL]: namespace } },
    },
    image: {
      Id: Image,
      RepoDigests: [`registry.invalid/${name}@sha256:${id(`${name}-image`)}`],
      Config: { Labels: { [REVISION_LABEL]: revision } },
    },
  };
}

/** Everything one run has running, as its own values and never as digests. */
function makeWorld({
  runId = RUN_ID,
  namespace = id("namespace"),
  password = DB_PASSWORD,
  at = "2026-12-24T21:30:00.000Z",
  rowId = "0b0b0b0b-1212-4343-8454-565656565656",
} = {}) {
  const hex = runId.replaceAll("-", "");
  return {
    runId,
    migrationSha256: id("migration"),
    ledger: ["V0018A", "V0152", "V0107"].map((version) => ({ version })),
    containers: {
      api_db: container("api", { namespace }),
      asterisk: container("pbx", { namespace }),
      worker: container("worker", { namespace }),
    },
    fixture: repoFile("tests/fixtures/voice-customer-service/cases-86.json"),
    data: {
      "core.tenants": [
        { tenant_id: rowId, tenant_code: `voice-audio-${hex}`, created_at: at },
      ],
      "service.areas": [
        { code: `AUDIO_${hex.toUpperCase()}`, lat: 24.92, radius_m: 1000 },
        { code: "FIXED", lat: 25, radius_m: 1 },
      ],
      "voice.line_binding": [{ dnis: `700${BigInt(`0x${hex}`)}` }],
      "registry.vehicles": [
        { plate_no: `SIM-${hex.slice(0, 8).toUpperCase()}` },
      ],
    },
    pbx: {
      loadedFiles: pbxFiles(),
      manifest: Buffer.from(PBX_MANIFEST),
      archivedManifest: Buffer.from(PBX_MANIFEST),
      archive: Buffer.from("synthetic package archive"),
    },
    corpus: { manifest: structuredClone(CORPUS), files: { ...CORPUS_FILES } },
    audio: { ...AUDIO },
    settings: {
      api_db: {
        DATABASE_URL: `postgresql://voice:${password}@127.0.0.1:5432/voice_audio_${hex}`,
        JWT_KEY_RING_JSON: `[{"privateKey":"${password}"}]`,
        VOICE_PBX_ROUTE_PROFILE_ID: rowId,
        AUTH_MODE: "test",
        HOSTNAME: hex.slice(0, 12),
      },
      asterisk: {
        "etc/ari.conf": `[media-spike]\ntype=user\npassword = ${password}\n`,
        "etc/pjsip.conf": "[spike-endpoint]\nallow=ulaw\n",
      },
      worker: {
        VOICE_MEDIA_INTERNAL_KEY: password,
        VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
        VOICE_EMPTY_TOKEN: "",
      },
    },
    content: {
      instructions: PROMPT,
      tools: [{ type: "function", ...structuredClone(TOOL) }],
    },
    provider: {
      provider: "deterministic",
      model: "scripted",
      region: "offline",
      protocol: "v1",
    },
  };
}

const DATA = {
  "core.tenants": [
    {
      tenant_id: "<run value>",
      tenant_code: "voice-audio-<run value>",
      created_at: "<run value>",
    },
  ],
  "service.areas": [
    { code: "AUDIO_<run value>", lat: "24.92", radius_m: 1000 },
    { code: "FIXED", lat: 25, radius_m: 1 },
  ],
  "voice.line_binding": [{ dnis: "700<run value>" }],
  "registry.vehicles": [{ plate_no: "SIM-<run value>" }],
};
const CONFIG = {
  api_db: {
    DATABASE_URL:
      "postgresql://<secret>@127.0.0.1:5432/voice_audio_<run value>",
    JWT_KEY_RING_JSON: "<secret>",
    VOICE_PBX_ROUTE_PROFILE_ID: "<run value>",
    AUTH_MODE: "test",
  },
  asterisk: {
    "etc/ari.conf": "[media-spike]\ntype=user\npassword = <secret>\n",
    "etc/pjsip.conf": "[spike-endpoint]\nallow=ulaw\n",
  },
  worker: {
    VOICE_MEDIA_INTERNAL_KEY: "<secret>",
    VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
    VOICE_EMPTY_TOKEN: "",
  },
};

/** What a controller would have frozen for `makeWorld()`. */
function makeScope(overrides = {}) {
  return {
    candidateSha,
    candidateIdHash: id("candidate"),
    apiImageDigest: `sha256:${id("api-image")}`,
    workerImageDigest: `sha256:${id("worker-image")}`,
    pbxPackageDigest: `sha256:${digestBytes("synthetic package archive")}`,
    pbxModuleManifest: artifactRef(digestBytes(PBX_MANIFEST)),
    schemaVersion: "0152",
    migrationSha256: id("migration"),
    fixtureSha256,
    dataSha256: manifestSha256(DATA),
    configSha256: manifestSha256(CONFIG),
    corpusSha256: manifestSha256(CORPUS),
    promptSha256: digestBytes(PROMPT),
    toolSchemaSha256: manifestSha256([TOOL]),
    environment: "isolated_hosted",
    runNamespaceHash: id("namespace"),
    evidenceClass: DETERMINISTIC,
    provider: "deterministic",
    model: "scripted",
    region: "offline",
    protocol: "v1",
    profile,
    audioProfile: { ...AUDIO },
    costCeilingUsdMicros: 0,
    ...overrides,
  };
}

const databaseOf = (world) => ({
  async query(sql) {
    assert.match(sql, /FROM admin\.schema_migrations/u);
    return { rows: world.ledger };
  },
});

const readersOf = (world) => ({
  inspectContainer: async (_resource, { stage }) => world.containers[stage],
  readFixture: async () => world.fixture,
  readData: async () => world.data,
  readPbxPackage: async () => world.pbx,
  readCorpus: async () => world.corpus,
  readAudioProfile: async () => world.audio,
  readSettings: async (_resource, { stage }) => world.settings[stage],
  readWorkerContent: async () => world.content,
  readProvider: async () => world.provider,
});

const resourcesOf = (world) =>
  new Map([
    [
      "api_db",
      {
        dbRunId: world.runId,
        database: databaseOf(world),
        schema: { migrationSha256: world.migrationSha256 },
      },
    ],
    // What `startRuntime` hands back repeats the approved namespace.
    ["asterisk", { runNamespaceHash: id("namespace"), candidateSha }],
    ["worker", { pid: 7000 }],
    ["provider", { session: "synthetic" }],
  ]);

/** Reads at `stage`, with every stage up to it running. */
function observe(world, stage = "provider", readers = readersOf(world)) {
  const resources = resourcesOf(world);
  return createResourceReadback(readers)[stage](resources.get(stage), {
    resources,
  });
}

/** Four pinned stages with every resource running, then a call stage. */
async function runPinned(world, { scope = makeScope(), readers } = {}) {
  const events = [];
  const resources = resourcesOf(world);
  const readback = createResourceReadback(readers ?? readersOf(world));
  const stage = createPinnedResourceStage({
    id: "provider",
    timeoutMs: 5000,
    approvedScope: scope,
    acquireResource: () => resources.get("provider"),
    observeResources: (resource, ctx) =>
      readback.provider(resource, { ...ctx, resources }),
    releaseResource: () => void events.push("released:provider"),
  });
  const result = await runLifecycle({
    runId: "pinned",
    stages: [
      {
        id: "earlier",
        timeoutMs: 5000,
        acquire: () => "earlier",
        release: () => void events.push("released:earlier"),
      },
      stage,
      {
        id: "call",
        timeoutMs: 5000,
        acquire: () => void events.push("call:started"),
        release: () => {},
      },
    ],
    scheduler: createManualScheduler(0),
    overallTimeoutMs: 20_000,
  });
  return { result, events };
}

const RELEASED = ["released:provider", "released:earlier"];

async function assertRefused(run, reason, label = String(reason)) {
  const { result, events } = await run;
  assert.equal(result.status, "failed", label);
  assert.equal(result.firstFailure.stageId, "provider", label);
  const { error } = result.firstFailure;
  if (typeof reason === "string") assert.equal(error.reason, reason, label);
  else assert.match(error.reason, reason, label);
  assert.equal(error.releaseStatus, "released", label);
  assert.deepEqual(events, RELEASED, label);
  return error;
}

// One real change per field, made to what is running.
const DRIFT = {
  candidateSha: (world) => {
    for (const name of ["api_db", "worker"]) {
      world.containers[name].image.Config.Labels[REVISION_LABEL] = otherSha;
    }
  },
  apiImageDigest: (world) => {
    world.containers.api_db.image.RepoDigests = [
      `registry.invalid/api@sha256:${id("other-api")}`,
    ];
  },
  workerImageDigest: (world) => {
    world.containers.worker.image.RepoDigests = [
      `registry.invalid/worker@sha256:${id("other-worker")}`,
    ];
  },
  pbxPackageDigest: (world) => {
    world.pbx.archive = Buffer.from("another archive");
  },
  schemaVersion: (world) => void world.ledger.push({ version: "V0153" }),
  migrationSha256: (world) => void (world.migrationSha256 = id("other")),
  fixtureSha256: (world) => {
    world.fixture = Buffer.concat([world.fixture, Buffer.from(" ")]);
  },
  dataSha256: (world) => void (world.data["service.areas"][0].lat = 24.93),
  configSha256: (world) => void (world.settings.api_db.AUTH_MODE = "strict"),
  corpusSha256: (world) => {
    const [location] = Object.keys(world.corpus.files);
    world.corpus.files[location] = Buffer.from("another recording");
  },
  promptSha256: (world) => void (world.content.instructions += " "),
  toolSchemaSha256: (world) => {
    world.content.tools[0].parameters.properties.areaCode.type = "integer";
  },
  provider: (world) => void (world.provider.provider = "gemini_live"),
  model: (world) => void (world.provider.model = "other-model"),
  region: (world) => void (world.provider.region = "elsewhere"),
  protocol: (world) => void (world.provider.protocol = "v2"),
  pbxModuleManifest: (world) => {
    const spaced = Buffer.from(`${PBX_MANIFEST}\n`);
    Object.assign(world.pbx, { manifest: spaced, archivedManifest: spaced });
  },
  audioProfile: (world) => void (world.audio.packetizationMs = 40),
};

// What each field needs, taken away or made unusable. Several per field. The
// third item is the stage that notices, if that is not the field's own.
const NOT_RUNNING = (stage) => (world) => {
  world.containers[stage].container.State.Running = false;
};
const LOSS = {
  runNamespaceHash: [
    ["unlabelled", (w) => (w.containers.api_db.container.Config.Labels = null)],
    [
      "malformed",
      (w) =>
        (w.containers.api_db.container.Config.Labels[RUN_NAMESPACE_LABEL] =
          "run-1"),
    ],
  ],
  candidateSha: [
    ["unlabelled", (w) => (w.containers.api_db.image.Config.Labels = null)],
    [
      "built from two commits",
      (w) =>
        (w.containers.worker.image.Config.Labels[REVISION_LABEL] = otherSha),
      "worker",
    ],
  ],
  apiImageDigest: [
    ["declared, not running", NOT_RUNNING("api_db")],
    ["no container", (w) => delete w.containers.api_db.container],
    ["never pushed", (w) => (w.containers.api_db.image.RepoDigests = [])],
    [
      "ambiguous",
      (w) =>
        w.containers.api_db.image.RepoDigests.push(
          `mirror.invalid/api@sha256:${id("mirror")}`,
        ),
    ],
    [
      "another image inspected",
      (w) => (w.containers.api_db.image.Id = `sha256:${id("tagged-later")}`),
    ],
    ["malformed", (w) => (w.containers.api_db.image.RepoDigests = ["api:dev"])],
  ],
  workerImageDigest: [
    ["declared, not running", NOT_RUNNING("worker")],
    ["never pushed", (w) => (w.containers.worker.image.RepoDigests = [])],
  ],
  pbxPackageDigest: [
    ["no archive", (w) => delete w.pbx.archive],
    [
      "archive of another package",
      (w) => (w.pbx.archivedManifest = Buffer.from("{}")),
    ],
    ["declared, not running", (w) => (w.pbx.loadedFiles = {})],
  ],
  pbxModuleManifest: [
    ["declared, not running", (w) => (w.pbx.loadedFiles = {})],
    [
      "running file differs from the package",
      (w) => (w.pbx.loadedFiles[MODULE] = Buffer.from("replaced")),
    ],
    [
      "running file is not in the package",
      (w) => (w.pbx.loadedFiles["opt/drts-pbx/lib/extra.so"] = Buffer.from("")),
    ],
    ["not JSON", (w) => (w.pbx.manifest = Buffer.from("no"))],
  ],
  schemaVersion: [
    ["empty ledger", (w) => (w.ledger = [])],
    ["malformed", (w) => w.ledger.push({ version: "latest" })],
    ["another scheme", (w) => w.ledger.push({ version: "20261224" })],
  ],
  migrationSha256: [
    ["not measured", (w) => delete w.migrationSha256],
    ["malformed", (w) => (w.migrationSha256 = "no")],
  ],
  fixtureSha256: [
    ["not loaded", (w) => delete w.fixture],
    ["empty", (w) => (w.fixture = Buffer.alloc(0))],
    ["a digest instead of bytes", (w) => (w.fixture = fixtureSha256)],
  ],
  dataSha256: [
    ["no tables", (w) => (w.data = {})],
    ["an empty table", (w) => (w.data["core.tenants"] = [])],
    ["unknown run", (w) => (w.runId = "db-run")],
    ["a run ID that is no UUID", (w) => (w.runId = "1a2b")],
  ],
  configSha256: [
    ["one component unread", (w) => delete w.settings.asterisk],
    ["one component empty", (w) => (w.settings.worker = {})],
    ["not text", (w) => (w.settings.worker.PORT = 1)],
  ],
  corpusSha256: [
    ["not loaded", (w) => delete w.corpus],
    [
      "one recording not loaded",
      (w) => delete w.corpus.files[Object.keys(w.corpus.files)[3]],
    ],
    ["no recordings", (w) => (w.corpus.manifest.utterances = [])],
  ],
  promptSha256: [
    ["not loaded", (w) => delete w.content.instructions],
    ["blank", (w) => (w.content.instructions = " ")],
  ],
  toolSchemaSha256: [
    ["not loaded", (w) => delete w.content.tools],
    ["empty", (w) => (w.content.tools = [])],
    ["no schema", (w) => delete w.content.tools[0].parameters],
  ],
  audioProfile: [
    ["packet time not observed", (w) => delete w.audio.packetizationMs],
    ["not observed", (w) => delete w.audio],
  ],
  ...Object.fromEntries(
    ["provider", "model", "region", "protocol"].map((name) => [
      name,
      [
        ["not reported", (w) => delete w.provider[name]],
        ["malformed", (w) => (w.provider[name] = "Bearer tok_very_secret")],
      ],
    ]),
  ),
};

const READER_OF = {
  runNamespaceHash: "inspectContainer",
  candidateSha: "inspectContainer",
  apiImageDigest: "inspectContainer",
  workerImageDigest: "inspectContainer",
  pbxPackageDigest: "readPbxPackage",
  pbxModuleManifest: "readPbxPackage",
  fixtureSha256: "readFixture",
  dataSha256: "readData",
  configSha256: "readSettings",
  corpusSha256: "readCorpus",
  promptSha256: "readWorkerContent",
  toolSchemaSha256: "readWorkerContent",
  provider: "readProvider",
  model: "readProvider",
  region: "readProvider",
  protocol: "readProvider",
  audioProfile: "readAudioProfile",
};

// ---------------------------------------------------------------------------
// 1. The interface
// ---------------------------------------------------------------------------

test("FIELD_STAGES gives each of the 19 pinned fields the stage that first supplies it", () => {
  assert.equal(PINNED_FIELDS.length, 19);
  assert.deepEqual(Object.keys(FIELD_STAGES).sort(), [...PINNED_FIELDS].sort());
  const at = (stage) =>
    PINNED_FIELDS.filter((name) => FIELD_STAGES[name] === stage);
  assert.deepEqual(
    Object.fromEntries(REQUIRED_STAGE_IDS.map((s) => [s, at(s)])),
    {
      api_db: [
        "runNamespaceHash",
        "candidateSha",
        "apiImageDigest",
        "schemaVersion",
        "migrationSha256",
        "fixtureSha256",
        "dataSha256",
      ],
      asterisk: ["pbxPackageDigest", "corpusSha256", "pbxModuleManifest"],
      worker: ["workerImageDigest", "configSha256"],
      provider: [
        "promptSha256",
        "toolSchemaSha256",
        "provider",
        "model",
        "region",
        "protocol",
        "audioProfile",
      ],
    },
  );
});

test("creating the readback reads nothing and gives one function per stage", () => {
  const readers = Object.fromEntries(
    Object.keys(readersOf(makeWorld())).map((name) => [name, offline]),
  );
  const readback = createResourceReadback(readers);
  assert.deepEqual(Object.keys(readback), [...REQUIRED_STAGE_IDS]);
});

test("an approved scope, an unknown option or a non-function is refused", () => {
  for (const readers of [
    { approvedScope: makeScope() },
    { readEverything: () => ({}) },
    { readFixture: Buffer.from("bytes") },
    { readFixture: undefined },
    null,
    [],
  ]) {
    assert.throws(() => createResourceReadback(readers), TypeError);
  }
});

test("each stage reads itself and the stages before it, each source once", async () => {
  for (const [index, stage] of REQUIRED_STAGE_IDS.entries()) {
    const world = makeWorld();
    const calls = [];
    const readers = Object.fromEntries(
      Object.entries(readersOf(world)).map(([name, read]) => [
        name,
        (resource, info) => {
          assert.equal(resource, resources.get(info.stage));
          calls.push(`${name}:${info.stage}`);
          return read(resource, info);
        },
      ]),
    );
    const resources = resourcesOf(world);
    const observed = await createResourceReadback(readers)[stage](
      resources.get(stage),
      { resources },
    );
    const acquired = REQUIRED_STAGE_IDS.slice(0, index + 1);
    assert.deepEqual(
      Object.keys(observed).sort(),
      PINNED_FIELDS.filter((name) =>
        acquired.includes(FIELD_STAGES[name]),
      ).sort(),
    );
    assert.equal(new Set(calls).size, calls.length);
    for (const call of calls) {
      assert.equal(acquired.includes(call.split(":")[1]), true, call);
    }
  }
});

test("a stage that hands over no resource supplies no field", async () => {
  const world = makeWorld();
  const readback = createResourceReadback(readersOf(world));
  assert.deepEqual(await readback.api_db(undefined, {}), {});
  assert.deepEqual(Object.keys(await readback.provider({}, {})).sort(), [
    "audioProfile",
    "model",
    "promptSha256",
    "protocol",
    "provider",
    "region",
    "toolSchemaSha256",
  ]);
});

// ---------------------------------------------------------------------------
// 2. The formal pinned stage, with every resource running
// ---------------------------------------------------------------------------

test("a complete run matches all 19 fields and releases once", async () => {
  const observed = await observe(makeWorld());
  const verdict = compareResourcePins(makeScope(), observed);
  assert.deepEqual(Object.keys(verdict.fields), [...PINNED_FIELDS]);
  assert.equal(verdict.reason, null);

  const { result, events } = await runPinned(makeWorld());
  assert.equal(result.status, "ready");
  await result.dispose();
  await result.dispose();
  assert.deepEqual(events, ["call:started", ...RELEASED]);
});

test("changing the approved values changes the verdict and never the readback", async () => {
  const seen = [];
  const readers = readersOf(makeWorld());
  const readback = createResourceReadback(readers);
  const other = Object.fromEntries(
    PINNED_FIELDS.filter((name) => name.endsWith("Sha256"))
      .filter((name) => name !== "fixtureSha256")
      .map((name) => [name, id(`other:${name}`)]),
  );
  for (const scope of [
    makeScope(),
    makeScope({
      ...other,
      candidateSha: otherSha,
      apiImageDigest: `sha256:${id("other")}`,
      model: "other",
    }),
  ]) {
    const resources = resourcesOf(makeWorld());
    const stage = createPinnedResourceStage({
      id: "provider",
      timeoutMs: 5000,
      approvedScope: scope,
      acquireResource: () => resources.get("provider"),
      observeResources: async (resource, ctx) => {
        const observed = await readback.provider(resource, {
          ...ctx,
          resources,
        });
        seen.push(observed);
        return observed;
      },
      releaseResource: () => {},
    });
    await stage.acquire({}).then(
      () => seen.push("match"),
      (error) => seen.push(error.reason),
    );
  }
  assert.deepEqual(seen[0], seen[2]);
  assert.deepEqual([seen[1], seen[3]], ["match", "candidateSha_mismatch"]);
});

describe("each field that drifts in the running resource stops the run", () => {
  it("has a change for every field", () => {
    assert.deepEqual(
      Object.keys(DRIFT).sort(),
      PINNED_FIELDS.filter((name) => name !== "runNamespaceHash").sort(),
    );
  });
  for (const [name, change] of Object.entries(DRIFT)) {
    it(name, async () => {
      const world = makeWorld();
      change(world);
      const { fields } = await assertRefused(
        runPinned(world),
        `${name}_mismatch`,
      );
      const others = Object.entries(fields).filter(([key]) => key !== name);
      assert.equal(
        others.every(([, { status }]) => status === "match"),
        true,
      );
    });
  }
});

describe("each field without a usable source is missing and never filled in", () => {
  it("has a loss for every field", () => {
    assert.deepEqual(Object.keys(LOSS).sort(), [...PINNED_FIELDS].sort());
  });
  for (const [name, losses] of Object.entries(LOSS)) {
    for (const [label, change] of losses) {
      it(`${name}: ${label}`, async () => {
        const world = makeWorld();
        change(world);
        assert.equal(Object.hasOwn(await observe(world), name), false);
        const { fields } = await assertRefused(runPinned(world), /_missing$/u);
        assert.equal(fields[name].status, "missing");
      });
    }
  }
});

test("a reader that is absent, throws or rejects leaves its fields missing", async () => {
  for (const [name, reader] of Object.entries(READER_OF)) {
    for (const broken of [undefined, boom, async () => boom(), () => null]) {
      const world = makeWorld();
      const readers = readersOf(world);
      if (broken) readers[reader] = broken;
      else delete readers[reader];
      const observed = await observe(world, "provider", readers);
      assert.equal(Object.hasOwn(observed, name), false, name);
      const verdict = compareResourcePins(makeScope(), observed);
      assert.equal(verdict.fields[name].status, "missing", name);
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Other executions
// ---------------------------------------------------------------------------

test("resources of another execution are cross_run", async () => {
  const world = makeWorld({ namespace: id("another run") });
  await assertRefused(runPinned(world), "runNamespaceHash_cross_run");
});

test("one resource of another execution among this run's own is refused", async () => {
  for (const stage of ["api_db", "asterisk", "worker"]) {
    const world = makeWorld();
    world.containers[stage].container.Config.Labels[RUN_NAMESPACE_LABEL] =
      id("another run");
    // No single namespace can be read, whichever of the two was approved.
    for (const namespace of ["namespace", "another run"]) {
      const scope = makeScope({ runNamespaceHash: id(namespace) });
      await assertRefused(
        runPinned(world, { scope }),
        "runNamespaceHash_missing",
        stage,
      );
    }
  }
});

test("the namespace that startRuntime repeats from the scope is not a reading", async () => {
  const world = makeWorld();
  delete world.containers.asterisk;
  const observed = await observe(world, "asterisk");
  assert.equal(Object.hasOwn(observed, "runNamespaceHash"), false);
});

// ---------------------------------------------------------------------------
// 4. What the digests cover
// ---------------------------------------------------------------------------

test("migrationSha256 is what postgres-run.ts measured, not a second calculation", async () => {
  const world = makeWorld();
  world.migrationSha256 = id("measured by withVoiceAudioDatabase");
  world.ledger = [{ version: "V0001", file_name: "x", checksum: "y" }];
  const observed = await observe(world, "api_db");
  assert.equal(observed.migrationSha256, world.migrationSha256);
  const source = repoFile(
    "tests/e2e/voice-audio/compose/resource-readback.mjs",
  ).toString();
  assert.equal(/checksum/u.test(source), false);
});

test("run IDs, row IDs, times and secrets do not move the data and config digests", async () => {
  const first = await observe(makeWorld());
  const second = await observe(
    makeWorld({
      runId: OTHER_RUN_ID,
      password: "hunter2-rotated",
      at: "2027-01-02T03:04:05+00:00",
      rowId: "77777777-1212-4343-8454-565656565656",
    }),
  );
  assert.equal(second.dataSha256, first.dataSha256);
  assert.equal(second.configSha256, first.configSha256);
});

test("row order does not move the data digest, but every other change does", async () => {
  const digest = async (change) => {
    const world = makeWorld();
    change(world);
    return (await observe(world, "api_db")).dataSha256;
  };
  const areas = "service.areas";
  const base = await digest(() => {});
  assert.equal(await digest((w) => w.data[areas].reverse()), base);
  for (const change of [
    (w) => w.data[areas].pop(),
    (w) => w.data[areas].push({ code: "FIXED", lat: 25, radius_m: 1 }),
    (w) => (w.data[areas][0].radius_m = 1001),
    (w) => (w.data["voice.extra"] = [{ on: true }]),
    (w) => delete w.data["registry.vehicles"],
  ]) {
    assert.notEqual(await digest(change), base);
  }
});

test("the config digest covers each component and whether a secret is set", async () => {
  const digest = async (change) => {
    const world = makeWorld();
    change(world.settings);
    return (await observe(world, "worker")).configSha256;
  };
  const base = await digest(() => {});
  assert.equal(await digest((s) => (s.api_db.HOSTNAME = "other")), base);
  for (const change of [
    (s) => (s.asterisk["etc/pjsip.conf"] = "[spike-endpoint]\nallow=alaw\n"),
    (s) => (s.worker.VOICE_PBX_NEGOTIATED_FORMAT = "alaw"),
    (s) => (s.worker.VOICE_MEDIA_INTERNAL_KEY = ""),
    (s) => (s.worker.VOICE_NEW_FLAG = "true"),
    (s) =>
      (s.api_db.DATABASE_URL = s.api_db.DATABASE_URL.replace("5432", "5433")),
  ]) {
    assert.notEqual(await digest(change), base);
  }
});

// ---------------------------------------------------------------------------
// 5. The formal runHarness with the real api_db, asterisk and worker factories
// ---------------------------------------------------------------------------

class FakeWorker extends EventEmitter {
  exitCode = null;
  signalCode = null;
  pid = 7000;

  kill() {
    setImmediate(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }
}

/**
 * One harness run. `readbackFor(stage)` gives that stage's `observeResources`,
 * and `wrap(stage, factory)` can replace the factory.
 */
async function runFormal(
  world,
  readbackFor,
  wrap = (_stage, factory) => factory,
) {
  const events = [];
  const scope = makeScope();
  const input = { stasisApp: "media-spike", ariUsername: "media-spike" };
  const ari = {
    httpBaseUrl: "http://127.0.0.1:18088",
    wsBaseUrl: "ws://127.0.0.1:18089",
  };
  const stageFactories = {
    api_db: createApiDbStageFactory({
      env: {},
      withDatabase: async (_env, use) => {
        await use({
          runId: world.runId,
          database: databaseOf(world),
          connectionString: world.settings.api_db.DATABASE_URL,
          schema: { migrationSha256: world.migrationSha256 },
        });
        events.push("released:api_db");
      },
      startApi: async () => {
        events.push("started:api_db");
        return { baseUrl: "http://127.0.0.1:18080/api" };
      },
      stopApi: async () => {},
      observeResources: readbackFor("api_db"),
    }),
    asterisk: createAsteriskStageFactory({
      ari,
      build: {},
      driver: { spawn: offline, probePreStart: offline },
      runtime: {
        startRuntime: async ({ isolation }) => {
          events.push("started:asterisk");
          return { status: "ready", ...isolation };
        },
        stopRuntime: async () => {
          events.push("released:asterisk");
          return { status: "stopped" };
        },
        cancelRuntime: offline,
      },
      observeResources: readbackFor("asterisk"),
    }),
    worker: createWorkerStageFactory({
      ...input,
      env: {},
      secrets: () => ({ ariPassword: "hunter2-a", internalKey: "hunter2-k" }),
      startWorker: () => {
        events.push("started:worker");
        const child = new FakeWorker();
        child.on("exit", () => events.push("released:worker"));
        return child;
      },
      probeReady: () => ({
        ariSubscribed: true,
        stasisApplication: input.stasisApp,
      }),
      observeResources: readbackFor("worker"),
    }),
    provider: () => ({
      timeoutMs: 5000,
      acquireResource: () => {
        events.push("started:provider");
        return { session: "synthetic" };
      },
      observeResources: readbackFor("provider"),
      releaseResource: () => void events.push("released:provider"),
    }),
  };
  const result = await runHarness({
    runId: "formal",
    request: { candidateSha, profile },
    control: { event: "pull_request", candidateSha, checkoutSha: candidateSha },
    approvedScope: scope,
    stageFactories: Object.fromEntries(
      Object.entries(stageFactories).map(([stage, factory]) => [
        stage,
        wrap(stage, factory),
      ]),
    ),
    driveCall: () => {
      events.push("call");
      return { status: "passed" };
    },
    timeouts: {
      acquireMs: 280_000,
      callMs: 45_000,
      drainMs: 10_000,
      releaseMs: 25_000,
    },
  });
  return { result, events };
}

/** The real readback at each of the four stages. */
function realReadback(world, readers = readersOf(world)) {
  const readback = createResourceReadback(readers);
  return (stage) => readback[stage];
}

function assertNoSecrets(...values) {
  for (const value of values) {
    for (const text of [
      inspect(value, { depth: 12, showHidden: true }),
      JSON.stringify(value),
    ]) {
      for (const secret of SECRETS) {
        assert.equal(text.includes(secret), false, "a secret leaked");
        const escaped = JSON.stringify(secret).slice(1, -1);
        assert.equal(text.includes(escaped), false, "a secret leaked");
      }
    }
  }
}

/** Refused at `stage`: nothing later starts, no call, each stage released once. */
function assertStoppedAt(stage, { result, events }, label) {
  assert.equal(result.status, "failed", label);
  const { phase, stageId, error } = result.firstFailure;
  assert.deepEqual([phase, stageId], ["acquire", stage], label);
  assert.equal(error.name, "ResourcePinDriftError", label);
  assert.equal(error.releaseStatus, "released", label);
  const acquired = REQUIRED_STAGE_IDS.slice(
    0,
    REQUIRED_STAGE_IDS.indexOf(stage) + 1,
  );
  assert.deepEqual(
    events,
    [
      ...acquired.map((id) => `started:${id}`),
      ...acquired.map((id) => `released:${id}`).reverse(),
    ],
    label,
  );
  assertNoSecrets(result, formatReport(result));
  return error;
}

test("with the real readback at all four stages, a matching run makes its calls and releases once", async () => {
  const world = makeWorld();
  const { result, events } = await runFormal(world, realReadback(world));
  assert.equal(result.status, "passed");
  assert.equal(result.livePasses, 0);
  assert.deepEqual(events, [
    ...REQUIRED_STAGE_IDS.map((stage) => `started:${stage}`),
    ...Array(10).fill("call"),
    ...REQUIRED_STAGE_IDS.map((stage) => `released:${stage}`).reverse(),
  ]);
});

describe("each drifted field stops runHarness at the stage where it is due", () => {
  for (const [name, change] of Object.entries(DRIFT)) {
    it(name, async () => {
      const world = makeWorld();
      change(world);
      const error = assertStoppedAt(
        FIELD_STAGES[name],
        await runFormal(world, realReadback(world)),
      );
      assert.equal(error.reason, `${name}_mismatch`);
      const due = REQUIRED_STAGE_IDS.indexOf(FIELD_STAGES[name]);
      for (const [other, { status }] of Object.entries(error.fields)) {
        if (other === name) continue;
        const later = REQUIRED_STAGE_IDS.indexOf(FIELD_STAGES[other]) > due;
        assert.equal(status, later ? "not_due" : "match", other);
      }
    });
  }
});

describe("each missing field stops runHarness at the stage where it is due", () => {
  for (const [name, losses] of Object.entries(LOSS)) {
    for (const [label, change, stage = FIELD_STAGES[name]] of losses) {
      it(`${name}: ${label}`, async () => {
        const world = makeWorld();
        change(world);
        const error = assertStoppedAt(
          stage,
          await runFormal(world, realReadback(world)),
        );
        assert.match(error.reason, /_missing$/u);
        assert.equal(error.fields[name].status, "missing");
      });
    }
  }
});

describe("a resource of another execution stops runHarness at its own stage", () => {
  const foreign = makeWorld({ namespace: id("another run") });
  for (const [stage, reason] of [
    ["api_db", "runNamespaceHash_cross_run"],
    // Beside this run's own resources there is no single namespace to read.
    ["asterisk", "runNamespaceHash_missing"],
    ["worker", "runNamespaceHash_missing"],
  ]) {
    it(stage, async () => {
      const world = makeWorld();
      world.containers[stage] = foreign.containers[stage];
      const run = await runFormal(world, realReadback(world));
      assert.equal(assertStoppedAt(stage, run).reason, reason);
    });
  }
});

describe("every stage compares the earlier fields again", () => {
  const foreign = makeWorld({ namespace: id("another run") });
  for (const [index, stage] of REQUIRED_STAGE_IDS.slice(1).entries()) {
    for (const [name, reason, change] of [
      [
        "another namespace",
        "runNamespaceHash_missing",
        (world) => (world.containers.api_db = foreign.containers.api_db),
      ],
      ["a new migration", "schemaVersion_mismatch", DRIFT.schemaVersion],
    ]) {
      it(`${name} after ${REQUIRED_STAGE_IDS[index]}`, async () => {
        const world = makeWorld();
        const readback = createResourceReadback(readersOf(world));
        const run = await runFormal(world, (current) => (resource, ctx) => {
          if (current === stage) change(world);
          return readback[current](resource, ctx);
        });
        assert.equal(assertStoppedAt(stage, run).reason, reason);
      });
    }
  }
});

test("a factory cannot choose which fields are due at its stage", async () => {
  const world = makeWorld();
  delete world.fixture;
  const readback = realReadback(world);
  const run = await runFormal(world, readback, (stage, factory) => (input) => {
    assert.equal(Object.hasOwn(input, "dueFields"), false, stage);
    return { ...factory(input), dueFields: ["runNamespaceHash"] };
  });
  const { reason } = assertStoppedAt("api_db", run);
  assert.equal(reason, "fixtureSha256_missing");
});

test("errors, connection strings, tokens and the prompt stay out of the results", async () => {
  const world = makeWorld();
  assertNoSecrets(await observe(world));
  const broken = Object.fromEntries(
    Object.keys(readersOf(world)).map((name) => [name, boom]),
  );
  world.ledger = null;
  const run = await runFormal(world, realReadback(world, broken));
  assertStoppedAt("api_db", run);
});

// What every stage of runHarness did before fields had a due stage, and still
// the default: see "When each field is due" in resource-pins.md.
test("without dueFields a stage compares all 19, so a real readback is refused at api_db", async () => {
  const resources = resourcesOf(makeWorld());
  const released = [];
  const stage = createPinnedResourceStage({
    id: "api_db",
    timeoutMs: 5000,
    approvedScope: makeScope(),
    acquireResource: () => resources.get("api_db"),
    observeResources: createResourceReadback(readersOf(makeWorld())).api_db,
    releaseResource: (resource) => void released.push(resource),
  });
  await assert.rejects(stage.acquire({}), ({ reason, fields }) => {
    assert.equal(reason, "workerImageDigest_missing");
    for (const [name, { status }] of Object.entries(fields)) {
      const readable = FIELD_STAGES[name] === "api_db";
      assert.equal(status, readable ? "match" : "missing", name);
    }
    return true;
  });
  assert.deepEqual(released, [resources.get("api_db")]);
});

test("an empty PBX password cannot mask the next line or a metadata auth switch", async () => {
  const config = async (codec, enabled) => {
    const world = makeWorld();
    world.settings.asterisk["etc/ari.conf"] = `password=  \nallow=${codec}\n`;
    world.settings.worker.VOICE_API_USE_METADATA_TOKEN = enabled;
    return (await observe(world)).configSha256;
  };
  const original = await config("ulaw", "true");
  assert.ok(original);
  assert.notEqual(original, await config("alaw", "true"));
  assert.notEqual(original, await config("ulaw", "false"));
});

// The only pins lost when one of the seven independent reads fails.
const PROVIDER_READS = {
  "inspectContainer/api_db": [
    "runNamespaceHash",
    "candidateSha",
    "apiImageDigest",
  ],
  "inspectContainer/asterisk": ["runNamespaceHash"],
  "inspectContainer/worker": [
    "runNamespaceHash",
    "candidateSha",
    "workerImageDigest",
  ],
  "readPbxPackage/asterisk": ["pbxPackageDigest", "pbxModuleManifest"],
  "readSettings/api_db": ["configSha256"],
  "readSettings/asterisk": ["configSha256"],
  "readSettings/worker": ["configSha256"],
};

for (const [failed, missing] of [
  [null, []],
  ...Object.entries(PROVIDER_READS),
]) {
  test(
    failed
      ? `provider waits for every read after ${failed} fails and rejects only its pins`
      : "provider overlaps seven independent reads once and validates all pins after reverse completion",
    async () => {
      const world = makeWorld();
      const resources = resourcesOf(world);
      const readers = readersOf(world);
      const started = [];
      const finished = [];
      const gates = new Map(
        Object.keys(PROVIDER_READS).map((name) => [
          name,
          Promise.withResolvers(),
        ]),
      );
      for (const method of [
        "inspectContainer",
        "readPbxPackage",
        "readSettings",
      ]) {
        const read = readers[method];
        readers[method] = async (resource, info) => {
          const name = `${method}/${info.stage}`;
          started.push(name);
          if (name === failed) boom();
          await gates.get(name).promise;
          const value = await read(resource, info);
          finished.push(name);
          return value;
        };
      }
      const database = resources.get("api_db").database;
      const query = database.query;
      database.query = async (...args) => {
        finished.push("schema");
        return query(...args);
      };
      const readData = readers.readData;
      readers.readData = (...args) => {
        finished.push("data");
        return readData(...args);
      };

      const read = createResourceReadback(readers).provider;
      const pending = read(resources.get("provider"), { resources });
      await nextTurn();
      const overlapping = started.slice();
      // On failure, hold a settings read past every container inspection.
      // Even a setting no longer needed for a digest must finish before SQL.
      const order = failed
        ? Object.keys(PROVIDER_READS).filter((name) => name !== failed)
        : overlapping.toReversed();
      for (const name of order.slice(0, -1)) gates.get(name).resolve();
      await nextTurn();
      const beforeLast = finished.slice();
      for (const gate of gates.values()) gate.resolve();
      const observed = await pending;
      assert.deepEqual(overlapping.sort(), Object.keys(PROVIDER_READS).sort());
      assert.deepEqual(beforeLast, order.slice(0, -1));
      assert.deepEqual(finished, [...order, "schema", "data"]);
      assert.equal(started.length, 7);
      assertNoSecrets(observed);
      const verdict = compareResourcePins(makeScope(), observed);
      assert.equal(verdict.consistent, !failed);
      assert.deepEqual(
        Object.keys(observed).sort(),
        PINNED_FIELDS.filter((name) => !missing.includes(name)).sort(),
      );
      for (const name of PINNED_FIELDS) {
        assert.equal(
          verdict.fields[name].status,
          missing.includes(name) ? "missing" : "match",
          name,
        );
      }
      if (failed) {
        const error = await assertRefused(
          runPinned(world, { readers }),
          verdict.reason,
        );
        assertNoSecrets(error);
      }
    },
  );
}

test("provider reads settings again after both a rejected and a successful read", async () => {
  const world = makeWorld();
  const readers = readersOf(world);
  const resources = resourcesOf(world);
  const settings = readers.readSettings;
  let fail = true;
  readers.readSettings = (resource, info) => {
    if (fail && info.stage === "worker") boom();
    return settings(resource, info);
  };
  const read = createResourceReadback(readers).provider;
  const observeProvider = () => read(resources.get("provider"), { resources });
  const missing = await observeProvider();
  assert.equal(Object.hasOwn(missing, "configSha256"), false);
  fail = false;
  const before = await observeProvider();
  assert.equal(compareResourcePins(makeScope(), before).consistent, true);
  world.settings.worker.VOICE_NEW_FLAG = "true";
  const after = await observeProvider();
  assert.equal(
    compareResourcePins(makeScope(), after).reason,
    "configSha256_mismatch",
  );
  assert.deepEqual({ ...before, configSha256: after.configSha256 }, after);
});

for (const stop of ["timed_out", "cancelled"]) {
  test(`a ${stop} provider closes once after the last read settles`, async () => {
    const world = makeWorld();
    const resources = resourcesOf(world);
    resources.delete("provider");
    const readers = readersOf(world);
    const scheduler = createManualScheduler();
    const cancellation = createLifecycleCancellation();
    const events = [];
    const pending = Promise.withResolvers();
    readers.readPbxPackage = async () => {
      events.push("reading");
      await pending.promise;
      events.push("read");
      return world.pbx;
    };
    const approvedScope = makeScope();
    const factory = createProviderStageFactory({
      open: () => ({ close: () => void events.push("closed") }),
      observeResources: createResourceReadback(readers).provider,
    });
    const stage = createPinnedResourceStage({
      id: "provider",
      approvedScope,
      ...factory({ approvedScope }),
    });
    const run = runLifecycle({
      runId: "pending-readback",
      stages: [
        { ...stage, acquire: (ctx) => stage.acquire({ ...ctx, resources }) },
      ],
      scheduler,
      cancellation,
      overallTimeoutMs: 20_000,
      onStageSettled: ({ status }) => events.push(status),
    });
    await nextTurn();
    if (stop === "cancelled") cancellation.cancel("operator_stop");
    else {
      scheduler.advance(14_999);
      await nextTurn();
      assert.deepEqual(events, ["reading"]);
      scheduler.advance(1);
    }
    await nextTurn();
    assert.deepEqual(events, ["reading", stop]);
    pending.resolve();
    const result = await run;
    assert.equal(
      result.firstFailure.reason,
      stop === "cancelled" ? "operator_stop" : "stage_deadline_elapsed",
    );
    assert.deepEqual(events, ["reading", stop, "read", "closed"]);
    assert.deepEqual(
      result.lateArrivals.map(({ status }) => status),
      ["late_released"],
    );
    assertNoSecrets(result);
  });
}
