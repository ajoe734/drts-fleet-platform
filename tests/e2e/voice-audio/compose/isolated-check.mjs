// Runs the three wired stages for real inside run-isolated.sh's container and
// writes receipt.json. It is a check of the wiring, not a second entry point:
//
// 1. `runLifecycle` alone, to show that the stages of ../run.mjs acquire and
//    release. Its readback is recorded, but this is not the formal comparison.
// 2. `runHarness`, the formal comparison, with a provider stage and a call
//    driver that are test doubles. It stops at the first field without a source.
// 3. ../run.mjs itself, which must refuse the same request before any start.
//
// The exit code is 0 if all of that happened and nothing stayed behind. It does
// not mean that the formal comparison passed.

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { wiring } from "../run.mjs";
import {
  createIsolatedStageFactories,
  isolatedSystem,
  STAGE_LABEL,
} from "./isolated-wiring.mjs";
import { runLifecycle } from "./lifecycle.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import {
  createMonotonicScheduler,
  formatReport,
  REQUIRED_STAGE_IDS,
  runHarness,
} from "./run-harness.mjs";

const run = promisify(execFile);
const [evidence] = process.argv.slice(2);
const { env } = process;
const candidateSha = env.VOICE_ISOLATED_CANDIDATE_SHA;
const STAGES = REQUIRED_STAGE_IDS.slice(0, 3);
// No interface of the running parts reports these. See resource-readback.md.
const WITHOUT_SOURCE = ["audioProfile", "promptSha256", "toolSchemaSha256"];
const read = (path) => readFileSync(path);
const save = (name, value) =>
  writeFileSync(`${evidence}/${name}`, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
const text = async (file, args) =>
  (await run(file, args, { timeout: 10_000 })).stdout;

const secrets = [new URL(env.VOICE_AUDIO_PG_CONTROL_URL).password];
let starts = 0;
const system = {
  secret(encoding) {
    const value = isolatedSystem.secret(encoding);
    secrets.push(value);
    return value;
  },
  spawn(...args) {
    starts += 1;
    return spawn(...args);
  },
};

/** Stage containers in this run's network. Another run can have its own. */
async function ownContainers() {
  const ids = await text("docker", [
    ...["container", "ls", "--all", "--quiet"],
    ...["--filter", `label=${STAGE_LABEL}`],
  ]);
  const found = await Promise.all(
    ids
      .split("\n")
      .filter(Boolean)
      .map((id) =>
        text("docker", [
          ...["container", "inspect", id],
          ...["--format", "{{.HostConfig.NetworkMode}} {{.Name}}"],
          // One that belongs to another run can be gone by now.
        ]).catch(() => ""),
      ),
  );
  return found
    .map((line) => line.trim().split(" "))
    .filter(([network]) => network === env.VOICE_COMPOSE_NETWORK)
    .map(([, name]) => name)
    .sort();
}

/** Whatever a stage could leave behind. */
async function inventory() {
  const { Pool } = createRequire(
    new URL("../../../../apps/api/package.json", import.meta.url),
  )("pg");
  const pool = new Pool({ connectionString: env.VOICE_AUDIO_PG_CONTROL_URL });
  try {
    const { rows } = await pool.query(
      "SELECT datname FROM pg_database ORDER BY datname",
    );
    return {
      sockets: (await text("ss", ["-Hnlut"]))
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(/\s+/u))
        .map((columns) => `${columns[0]} ${columns[4]}`)
        .sort(),
      processes: readdirSync("/proc")
        .filter((name) => /^\d+$/u.test(name))
        .flatMap((pid) => {
          try {
            return [
              `${pid} ${readFileSync(`/proc/${pid}/comm`, "utf8").trim()}`,
            ];
          } catch {
            return []; // It ended while being listed.
          }
        })
        // PostgreSQL starts and ends its own helpers.
        .filter((entry) => !/ (?:postgres|ss)$/u.test(entry)),
      databases: rows.map(({ datname }) => datname),
      containers: await ownContainers(),
      work: readdirSync(env.VOICE_COMPOSE_WORK),
    };
  } finally {
    await pool.end();
  }
}

/** What the checkout, the build and the package say, without the running parts. */
async function independentValues() {
  const imageDigest = (reference) =>
    reference.slice(reference.indexOf("@") + 1);
  // db-apply.sh skips a migration whose content it has already applied.
  const applied = new Map();
  for (const name of readdirSync("infra/migrations").sort()) {
    if (!/^V[0-9A-Z]+__.+\.sql$/u.test(name)) continue;
    const checksum = digestBytes(read(`infra/migrations/${name}`));
    if (applied.has(checksum)) continue;
    applied.set(checksum, {
      version: name.split("__")[0],
      file_name: name,
      checksum,
    });
  }
  const migrations = [...applied.values()].sort((a, b) =>
    a.version < b.version ? -1 : 1,
  );
  const fixtures = "tests/fixtures";
  const report = JSON.parse(
    await text("python3", [
      ...["-B", "tests/e2e/voice-audio/asterisk/isolated/verify_pbx.py"],
      env.VOICE_COMPOSE_PBX_PACKAGE,
    ]),
  );
  return {
    candidateSha,
    apiImageDigest: imageDigest(env.VOICE_COMPOSE_API_IMAGE),
    workerImageDigest: imageDigest(env.VOICE_COMPOSE_WORKER_IMAGE),
    pbxPackageDigest: `sha256:${report.archive_sha256}`,
    pbxModuleManifest: artifactRef(report.manifest_sha256),
    schemaVersion: migrations.at(-1).version.slice(1),
    migrationSha256: digestBytes(JSON.stringify(migrations)),
    fixtureSha256: digestBytes(
      read(`${fixtures}/voice-customer-service/cases-86.json`),
    ),
    corpusSha256: manifestSha256(
      JSON.parse(read(`${fixtures}/voice-audio-e2e/manifest.json`)),
    ),
  };
}

const newScope = (values) => ({
  // A value that is not known yet. It equals no readback.
  dataSha256: digestBytes("not known"),
  configSha256: digestBytes("not known"),
  promptSha256: digestBytes("not known"),
  toolSchemaSha256: digestBytes("not known"),
  ...values,
  candidateIdHash: digestBytes(`candidate:${candidateSha}`),
  runNamespaceHash: randomBytes(32).toString("hex"),
  environment: "isolated_hosted",
  evidenceClass: DETERMINISTIC,
  provider: "deterministic",
  model: "scripted",
  region: "offline",
  protocol: "v1",
  profile: "D1_contract_unit",
  audioProfile: {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: 20,
  },
  costCeilingUsdMicros: 0,
});

/** The three stages without the formal comparison: acquire, read, release. */
async function runStages(approvedScope) {
  const scheduler = createMonotonicScheduler();
  const factories = createIsolatedStageFactories({ system });
  const runId = randomUUID();
  const held = new Map();
  const observed = {};
  const ms = Object.fromEntries(
    STAGES.map((id) => [id, { acquire: [], read: [], release: [] }]),
  );
  const timed = async (times, work) => {
    const started = scheduler.now();
    try {
      return await work();
    } finally {
      times.push(scheduler.now() - started);
    }
  };
  const stages = STAGES.map((id) => {
    const stage = factories[id]({
      runId,
      candidateSha,
      profile: approvedScope.profile,
      approvedScope,
    });
    return {
      id,
      timeoutMs: stage.timeoutMs,
      async acquire(ctx) {
        const context = { ...ctx, resources: new Map(held) };
        const resource = await timed(ms[id].acquire, () =>
          stage.acquireResource(context),
        );
        held.set(id, resource);
        observed[id] = await timed(ms[id].read, () =>
          stage.observeResources(resource, context),
        );
        return resource;
      },
      release: (resource, info) =>
        timed(ms[id].release, () => stage.releaseResource(resource, info)),
    };
  });
  const lifecycle = await runLifecycle({
    runId,
    stages,
    scheduler,
    overallTimeoutMs: wiring.timeouts.acquireMs,
  });
  const whileRunning = await inventory();
  const cleanup = lifecycle.dispose
    ? await lifecycle.dispose()
    : lifecycle.cleanup;
  const { status, firstFailure } = lifecycle;
  return {
    status,
    firstFailure: firstFailure && {
      stageId: firstFailure.stageId,
      reason: firstFailure.reason,
      code: firstFailure.error?.code ?? null,
      detail: firstFailure.error?.reason ?? null,
    },
    stages: lifecycle.stages.map(({ id, status }) => ({ id, status })),
    cleanup: cleanup.map(({ id, status, error }) => ({
      id,
      status,
      reason: error?.reason ?? null,
    })),
    ms,
    whileRunning,
    observed,
  };
}

/** The formal comparison. Provider and call driver are doubles that only count. */
async function runFormal(approvedScope, control) {
  const calls = { providerAcquired: 0, callsDriven: 0 };
  const result = await runHarness({
    runId: randomUUID(),
    request: { candidateSha, profile: approvedScope.profile },
    control,
    approvedScope,
    stageFactories: {
      ...createIsolatedStageFactories({ system }),
      provider: () => ({
        timeoutMs: 15_000,
        async acquireResource() {
          calls.providerAcquired += 1;
          return {};
        },
        observeResources: async () => ({}),
        releaseResource: async () => {},
      }),
    },
    async driveCall() {
      calls.callsDriven += 1;
      return { status: "blocked", reason: "test_double" };
    },
    timeouts: wiring.timeouts,
  });
  return { ...JSON.parse(formatReport(result)), testDoubles: calls };
}

/** The real entry point with a request that is valid in every other way. */
async function runEntryPoint(approvedScope, control) {
  save("scope.json", approvedScope);
  save("control.json", control);
  const outcome = await run(process.execPath, [
    "tests/e2e/voice-audio/run.mjs",
    ...["--candidate", candidateSha, "--profile", approvedScope.profile],
    ...["--control", `${evidence}/control.json`],
    ...["--scope", `${evidence}/scope.json`],
  ]).then(
    ({ stdout }) => ({ exitCode: 0, stdout }),
    ({ code, stdout }) => ({ exitCode: code, stdout }),
  );
  const { status, firstFailure, liveAuthorized, livePasses, stages } =
    JSON.parse(outcome.stdout);
  return {
    exitCode: outcome.exitCode,
    status,
    firstFailure,
    liveAuthorized,
    livePasses,
    stages,
  };
}

/** Where each pinned field stands. A value is only ever one that was read. */
function fieldTable(expected, { observed }) {
  const stateOf = (field, stageId) => {
    if (!STAGES.includes(stageId)) return "no_stage";
    // A later stage reads the field again. All readings must agree.
    const values = STAGES.slice(STAGES.indexOf(stageId)).map(
      (id) => observed[id]?.[field],
    );
    if (values.some((value) => !isDeepStrictEqual(value, values[0]))) {
      return "unstable";
    }
    if (values[0] === undefined) return "missing";
    if (!Object.hasOwn(expected, field)) return "read";
    return isDeepStrictEqual(values[0], expected[field])
      ? "equal"
      : "different";
  };
  return Object.fromEntries(
    Object.entries(FIELD_STAGES).map(([field, stageId]) => [
      field,
      {
        stageId,
        state: stateOf(field, stageId),
        value: observed[stageId]?.[field] ?? null,
      },
    ]),
  );
}

function filesWithSecrets(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`)
    .filter((path) => {
      const content = readFileSync(path, "latin1");
      return secrets.some((secret) => content.includes(secret));
    });
}

const startedAt = new Date().toISOString();
const expected = await independentValues();
const control = {
  event: "pull_request",
  candidateSha,
  checkoutSha: candidateSha,
};
// Its compiler keeps a helper process until this process ends. Load it first, so
// that the inventories below differ only by what a stage started.
isolatedSystem.loadProduct();
// ../run.mjs prints its report there, so the stages may write nothing to it.
let stdoutWrites = 0;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
  stdoutWrites += 1;
  return write(...args);
};
const before = await inventory();

const scope = newScope(expected);
const entryPoint = await runEntryPoint(scope, control);
const afterEntryPoint = await inventory();

const lifecycle = await runStages(scope);
const afterLifecycle = await inventory();
const startsInLifecycle = starts;
expected.runNamespaceHash = scope.runNamespaceHash;
const fields = fieldTable(expected, lifecycle);

// The digests that only a migrated database and a running PBX can give are
// frozen from the run above. The second run must reproduce them.
const formalScope = newScope({
  ...expected,
  dataSha256: fields.dataSha256.value ?? digestBytes("not known"),
  configSha256: fields.configSha256.value ?? digestBytes("not known"),
});
const formal = await runFormal(formalScope, control);
const after = await inventory();

const missing = Object.keys(fields).filter(
  (field) => fields[field].state === "missing",
);
const checks = {
  entryPointRefusedAtProvider:
    entryPoint.exitCode === 2 &&
    entryPoint.firstFailure.reason === "missing_stage" &&
    entryPoint.firstFailure.stageId === "provider" &&
    entryPoint.liveAuthorized === false &&
    entryPoint.livePasses === 0,
  entryPointStartedNothing: isDeepStrictEqual(afterEntryPoint, before),
  eachStageAcquiredAndReleasedOnce:
    lifecycle.status === "ready" &&
    startsInLifecycle === STAGES.length &&
    STAGES.every(
      (id) =>
        lifecycle.ms[id].acquire.length === 1 &&
        lifecycle.ms[id].release.length === 1,
    ) &&
    lifecycle.cleanup.length === STAGES.length &&
    lifecycle.cleanup.every(({ status }) => status === "released"),
  releasesWithinLimit: STAGES.every((id) =>
    lifecycle.ms[id].release.every((ms) => ms < wiring.timeouts.releaseMs),
  ),
  readableFieldsMatch: Object.values(fields).every(({ state }) =>
    ["equal", "read", "missing", "no_stage"].includes(state),
  ),
  // Only a comparison without a difference lets a stage count as acquired.
  apiDbComparedEqual:
    formal.stages[0]?.id === "api_db" && formal.stages[0].status === "acquired",
  onlyKnownFieldsMissing: isDeepStrictEqual(
    [...missing].sort(),
    [...WITHOUT_SOURCE].sort(),
  ),
  formalComparisonStoppedAtAudioProfile:
    formal.firstFailure?.stageId === "asterisk" &&
    formal.firstFailure.error?.reason === "audioProfile_missing" &&
    formal.testDoubles.providerAcquired === 0 &&
    formal.testDoubles.callsDriven === 0,
  nothingWrittenToStdout: stdoutWrites === 0,
  nothingLeftAfterLifecycle: isDeepStrictEqual(afterLifecycle, before),
  nothingLeftAtTheEnd: isDeepStrictEqual(after, before),
};
save("lifecycle.json", lifecycle);
save("formal-comparison.json", formal);
checks.noSecretInEvidence = filesWithSecrets(evidence).length === 0;
save("receipt.json", {
  startedAt,
  finishedAt: new Date().toISOString(),
  candidateSha,
  environment: "isolated containers on the development VM",
  // The formal comparison did not pass. It stopped at the field named here.
  formalComparison: {
    passed: false,
    stageId: formal.firstFailure?.stageId ?? null,
    reason: formal.firstFailure?.error?.reason ?? null,
    provider: "test double, not reached",
    callDriver: "test double, not reached",
  },
  checks,
  fields,
  stageMs: lifecycle.ms,
  inventory: { before, afterEntryPoint, afterLifecycle, after },
  entryPoint,
});
const failed = Object.keys(checks).filter((name) => !checks[name]);
console.log(
  JSON.stringify({ failed, missing, formal: formal.firstFailure }, null, 2),
);
process.exitCode = failed.length ? 1 : 0;
