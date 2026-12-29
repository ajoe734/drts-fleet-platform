// Measure the isolated build once, then invoke the real CLI in a fresh
// database for each diagnostic. None grants hosted or live credit.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { withBookingPair } from "./dispatch-isolation.mjs";
import {
  batchScopes,
  canReproduceBookingFailure,
  verifyBatchPair,
  withBookingBatch,
  archiveDiagnostic,
  checkSameBooking,
  checkRefusalRun,
} from "./booking-integration.mjs";
import { confirmedBooking } from "./booking-consent.mjs";
import { verifyTriggerDiagnostics } from "./scenario-triggers.mjs";
import { verifyRejection } from "./rejection-call.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";
import { wiring } from "../run.mjs";
import {
  createIsolatedStageFactories,
  isolatedSystem,
  recordingPolicy,
  STAGE_LABEL,
} from "./isolated-wiring.mjs";
import { runLifecycle } from "./lifecycle.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import {
  createMonotonicScheduler,
  REQUIRED_STAGE_IDS,
} from "./run-harness.mjs";

const run = promisify(execFile);
const [evidence] = process.argv.slice(2);
const { env } = process;
const candidateSha = env.VOICE_ISOLATED_CANDIDATE_SHA;
const STAGES = REQUIRED_STAGE_IDS;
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
  async startRecordingStore() {
    const store = await isolatedSystem.startRecordingStore();
    secrets.push(
      store.environment.VOICE_RECORDING_S3_ACCESS_KEY_ID,
      store.environment.VOICE_RECORDING_S3_SECRET_ACCESS_KEY,
    );
    return store;
  },
  secret(encoding) {
    const value = isolatedSystem.secret(encoding);
    secrets.push(value);
    return value;
  },
  spawn(...args) {
    if (args[0] === "docker") starts += 1;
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
  profile: "media_only_deterministic",
  audioProfile: {
    codec: "PCMU",
    sampleRateHz: 8000,
    channels: 1,
    packetizationMs: 20,
  },
  costCeilingUsdMicros: 0,
});

/** All stages without the formal comparison: acquire, read, release. */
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

/** The real entry point with a request that is valid in every other way. */
async function runEntryPoint(
  approvedScope,
  variant = "",
  pairInput = "",
  batchInput = "",
) {
  const path = variant ? `${variant}-scope.json` : "scope.json";
  save(path, approvedScope);
  const outcome = await run(
    process.execPath,
    [
      "tests/e2e/voice-audio/run.mjs",
      ...["--candidate", candidateSha, "--profile", approvedScope.profile],
      ...["--control", `${evidence}/control.json`],
      ...["--scope", `${evidence}/${path}`],
    ],
    {
      env: {
        ...env,
        VOICE_COMPOSE_PRIVATE_BATCH: batchInput,
        VOICE_COMPOSE_DISPATCH_PAIR: pairInput,
        VOICE_COMPOSE_FAULT: variant === "cut" ? "cut_return" : "",
        VOICE_COMPOSE_REJECTION_DIAGNOSTIC: variant === "refusal" ? "1" : "",
      },
    },
  ).then(
    ({ stdout }) => ({ exitCode: 0, stdout }),
    ({ code, stdout }) => ({ exitCode: code, stdout }),
  );
  return { ...JSON.parse(outcome.stdout), exitCode: outcome.exitCode };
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
  event: "workflow_dispatch",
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
const lifecycle = await runStages(scope);
const afterLifecycle = await inventory();
expected.runNamespaceHash = scope.runNamespaceHash;
const fields = fieldTable(expected, lifecycle);
save("lifecycle.json", lifecycle);
const missing = Object.keys(fields).filter(
  (k) => !["equal", "read"].includes(fields[k].state),
);
const checks = {
  acquiredAndReleased:
    lifecycle.status === "ready" &&
    starts === 3 &&
    STAGES.every(
      (id) =>
        lifecycle.ms[id].acquire.length === 1 &&
        lifecycle.ms[id].release.length === 1 &&
        lifecycle.ms[id].release[0] < wiring.timeouts.releaseMs,
    ) &&
    lifecycle.cleanup.length === STAGES.length &&
    lifecycle.cleanup.every((s) => s.status === "released"),
  measuredAll: Object.keys(fields).length === 19 && !missing.length,
  cleanAfterMeasurement: isDeepStrictEqual(before, afterLifecycle),
};
let frozen;
let refusalScope;
const bookingLog = (name, run) => {
  const path =
    run && `${env.VOICE_COMPOSE_LOGS}/call-${run.runId}/${name}.json`;
  return path && existsSync(path) ? JSON.parse(read(path)) : null;
};
let isolation = null;
let isolationFailure = null;
let entryPoint = null;
let negative = null;
let rejection = null;
if (Object.values(checks).every(Boolean)) {
  const measured = Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [name, field.value]),
  );
  frozen = {
    ...scope,
    ...measured,
    runNamespaceHash: randomBytes(32).toString("hex"),
  };
  save("freeze.json", {
    fields,
    measuredNamespaceHash: scope.runNamespaceHash,
    replayNamespaceHash: frozen.runNamespaceHash,
    scopeSha256: manifestSha256(frozen),
    candidateSha,
  });
  save("control.json", control);
  try {
    isolation = await withBookingPair(
      {
        candidateSha,
        product: isolatedSystem.loadProduct(),
        environment: env,
        root: env.VOICE_COMPOSE_WORK,
        policy: () => recordingPolicy({}),
      },
      async (input) => {
        entryPoint = await runEntryPoint(
          frozen,
          "",
          input("consent", frozen.runNamespaceHash),
        );
        save("positive.json", entryPoint);
        if (
          entryPoint.results.passed.some((s) => s.id === "sip_basic") &&
          entryPoint.cleanup.every((s) => s.status === "released")
        ) {
          negative = await runEntryPoint(
            { ...frozen, runNamespaceHash: randomBytes(32).toString("hex") },
            "cut",
          );
          if (
            negative.cleanup.length === 4 &&
            negative.cleanup.every((s) => s.status === "released")
          ) {
            refusalScope = {
              ...frozen,
              runNamespaceHash: randomBytes(32).toString("hex"),
            };
            rejection = await runEntryPoint(
              refusalScope,
              "refusal",
              input("refusal", refusalScope.runNamespaceHash),
            );
          }
        }
        const trace = (entry, scope, consent) => {
          if (!entry) return;
          const bytes = read(
            `${env.VOICE_COMPOSE_LOGS}/call-${entry.runId}/booking.json`,
          );
          const dispatch = bookingLog("dispatch", entry);
          const booking = consent
            ? JSON.parse(bytes)
            : checkRefusalRun(scope, entry, bytes, dispatch);
          if (consent) {
            if (!confirmedBooking(booking, dispatch)) return;
            checkSameBooking(scope, entry, booking, dispatch);
          }
          return { entry, bytes, booking, dispatch };
        };
        return {
          consent: trace(entryPoint, frozen, true),
          refusal: trace(rejection, refusalScope, false),
        };
      },
    );
  } catch (error) {
    isolationFailure = /^[a-z_]{1,64}$/u.test(error?.code ?? "")
      ? error.code
      : "unverified";
  }
}
checks.dispatchIsolation =
  isolation?.candidateSha === candidateSha && Boolean(isolation);
const afterSingle = await inventory();
const media =
  entryPoint && `${env.VOICE_COMPOSE_LOGS}/call-${entryPoint.runId}/media.json`;
checks.pinned =
  entryPoint?.stages.map((s) => s.id).join() === STAGES.join() &&
  entryPoint.stages.every((s) => s.status === "acquired") &&
  entryPoint.cleanup.length === 4 &&
  entryPoint.cleanup.every((s) => s.status === "released");
const booking = bookingLog("booking", entryPoint);
const dispatch = bookingLog("dispatch", entryPoint);
const passed = SMOKE_STEP_IDS.slice(0, 3);
const blocked = SMOKE_STEP_IDS.slice(3).map((id) => ({
  id,
  reason: "live_not_authorized",
}));
checks.diagnostic =
  entryPoint?.exitCode === 2 &&
  entryPoint.status === "blocked" &&
  !entryPoint.firstFailure &&
  !entryPoint.liveAuthorized &&
  entryPoint.livePasses === 0 &&
  entryPoint.candidateSha === candidateSha &&
  isDeepStrictEqual(entryPoint.results.blocked, blocked) &&
  isDeepStrictEqual(
    entryPoint.results.passed.map((s) => s.id),
    passed,
  ) &&
  existsSync(media) &&
  JSON.parse(read(media)).runId === entryPoint.runId;
checks.confirmedBooking = confirmedBooking(booking, dispatch);
let scenarioTriggers = null;
checks.scenarioTriggers = false;
if (checks.diagnostic) {
  try {
    scenarioTriggers = await verifyTriggerDiagnostics({
      directory: `${env.VOICE_COMPOSE_LOGS}/call-${entryPoint.runId}`,
      candidateSha,
      runNamespaceHash: frozen.runNamespaceHash,
    });
    // Missing observations must prevent a dial. They cannot count as
    // evidence of a successful H11 diagnostic on the isolated positive run.
    checks.scenarioTriggers =
      scenarioTriggers.formalPasses === 0 &&
      !scenarioTriggers.missingObservations.length &&
      isDeepStrictEqual(
        scenarioTriggers.races.map(({ race, owner, scheduled }) => [
          race,
          owner,
          scheduled,
        ]),
        [
          ["callback_first", "ai", 1],
          ["agent_first", "human", 0],
          ["withdrawal_failed", "human", 0],
        ],
      );
  } catch (error) {
    scenarioTriggers = {
      failure: /^trigger_[a-z_]+$/u.test(error?.code)
        ? error.code
        : "trigger_readback_failed",
    };
  }
}
const cutMedia =
  negative && `${env.VOICE_COMPOSE_LOGS}/call-${negative.runId}/media.json`;
checks.truncated =
  negative?.exitCode === 1 &&
  negative.runId !== entryPoint.runId &&
  negative.candidateSha === candidateSha &&
  !negative.liveAuthorized &&
  negative.livePasses === 0 &&
  negative.firstFailure?.stepId === "sip_basic" &&
  negative.firstFailure.error?.code === "return_truncated" &&
  negative.cleanup.length === 4 &&
  negative.cleanup.every((s) => s.status === "released") &&
  existsSync(cutMedia) &&
  JSON.parse(read(cutMedia)).cutReturn === true;
// The refusal has its own run namespace and full lifecycle. It can never
// satisfy the positive call or change the number of live smoke passes.
checks.rejection = false;
let refusalFailure = null;
try {
  const { utterances } = JSON.parse(
    read("tests/fixtures/voice-audio-e2e/manifest.json"),
  );
  const refusedDispatch = bookingLog("dispatch", rejection);
  checks.rejection = verifyRejection({
    candidate: candidateSha,
    refusalSha256: utterances.find(
      (t) => t.case_id === "VA-C12" && t.turn_id === "utt_c12_01",
    )?.transcoded.sha256,
    positive: { ...entryPoint, booking },
    control: negative,
    run: rejection,
    booking:
      rejection &&
      checkRefusalRun(
        refusalScope,
        rejection,
        read(`${env.VOICE_COMPOSE_LOGS}/call-${rejection.runId}/booking.json`),
        refusedDispatch,
      ),
    dispatch: refusedDispatch,
  });
} catch (error) {
  refusalFailure = error.code ?? "missing_refusal_evidence";
}
checks.nothingWrittenToStdout = stdoutWrites === 0;
checks.nothingLeftAtTheEnd = isDeepStrictEqual(before, afterSingle);
checks.noSecretInEvidence = filesWithSecrets(evidence).length === 0;
let diagnosticArchive = null;
let archiveFailure = null;
if (Object.values(checks).every(Boolean)) {
  try {
    const { stdout: pbx } = await run(
      "tar",
      [
        "-xzOf",
        env.VOICE_COMPOSE_PBX_PACKAGE,
        "opt/drts-pbx/share/drts-build.json",
      ],
      { encoding: "buffer", timeout: 10000 },
    );
    diagnosticArchive = await archiveDiagnostic(
      evidence,
      `${env.VOICE_COMPOSE_LOGS}/call-${entryPoint.runId}`,
      frozen,
      entryPoint,
      pbx,
    );
  } catch (error) {
    archiveFailure = /^[a-z_]+$/u.test(error?.code)
      ? error.code
      : "archive_failed";
  }
}
checks.privateDiagnostic = Boolean(diagnosticArchive);
// Preserve all three original diagnostics and their archive. Recheck the
// same 19 pins through run.mjs for each independent batch.
const batches = [];
let batchFailure;
if (env.VOICE_COMPOSE_LOCAL_CONCURRENT === "1") {
  const controlsPassed = Object.values(checks).every(Boolean);
  checks.concurrent = false;
  try {
    if (
      !frozen ||
      !checks.pinned ||
      !checks.truncated ||
      !checks.nothingLeftAtTheEnd ||
      !checks.nothingWrittenToStdout ||
      !checks.noSecretInEvidence ||
      (!controlsPassed &&
        !canReproduceBookingFailure(entryPoint, rejection, candidateSha))
    )
      throw new Error("missing_controls");
    if (!controlsPassed) {
      const failure = entryPoint.firstFailure ?? rejection.firstFailure;
      batchFailure = "control_" + failure.error.code;
    }
    const scopes = batchScopes(frozen, [
      randomBytes(32).toString("hex"),
      randomBytes(32).toString("hex"),
    ]);
    const results = [];
    for (const [i, scope] of scopes.entries()) {
      const size = i + 2;
      const record = { size, namespace: scope.runNamespaceHash };
      batches.push(record);
      try {
        if (!isDeepStrictEqual(before, await inventory()))
          throw new Error("dirty_batch");
        const result = await withBookingBatch(
          {
            scope,
            product: isolatedSystem.loadProduct(),
            environment: env,
            policy: () => recordingPolicy({}),
            size,
            inventory,
          },
          async (wire) => {
            const entry = await runEntryPoint(scope, "batch-" + size, "", wire);
            save("batch-" + size + "-entry.json", entry);
            record.runId = entry.runId;
            return entry;
          },
        );
        save("batch-" + size + ".json", result);
        record.totals = result.totals;
        results.push(result);
      } catch (error) {
        record.failure = batchReason(error);
      }
      record.after = await inventory();
      if (!isDeepStrictEqual(before, record.after))
        throw new Error("cleanup_incomplete");
    }
    checks.concurrent = verifyBatchPair(scopes, results) && controlsPassed;
  } catch (error) {
    batchFailure ??= batchReason(error);
  }
}
function batchReason(error) {
  const slug = (v) =>
    typeof v === "string" && /^[a-z_]{1,64}$/u.test(v) ? v : undefined;
  return slug(error?.code) ?? slug(error?.message) ?? "batch_failed";
}
const after = batches.length ? await inventory() : afterSingle;
checks.nothingLeftAtTheEnd &&= isDeepStrictEqual(before, after);
checks.nothingWrittenToStdout &&= stdoutWrites === 0;
checks.noSecretInEvidence &&= filesWithSecrets(evidence).length === 0;
save("receipt.json", {
  diagnosticArchive,
  ...(env.VOICE_COMPOSE_LOCAL_CONCURRENT === "1"
    ? { batches, batchFailure }
    : {}),
  archiveFailure,
  startedAt,
  finishedAt: new Date().toISOString(),
  candidateSha,
  environment: "isolated containers on the development VM",
  checks,
  scenarioTriggers,
  fields,
  stageMs: lifecycle.ms,
  inventory: { before, afterLifecycle, after },
  entryPoint,
  negative,
  isolation,
  isolationFailure,
  rejection,
  refusalFailure,
});
const failed = Object.keys(checks).filter((name) => !checks[name]);
console.log(
  JSON.stringify(
    {
      failed,
      batchFailure,
      archiveFailure,
      isolationFailure,
      missing,
      missingTriggerObservations: scenarioTriggers?.missingObservations,
      acquire: lifecycle.firstFailure,
      formal: entryPoint?.firstFailure,
      cut: negative?.firstFailure,
      refusal: rejection?.firstFailure ?? refusalFailure,
    },
    null,
    2,
  ),
);
process.exitCode = failed.length ? 1 : 0;
