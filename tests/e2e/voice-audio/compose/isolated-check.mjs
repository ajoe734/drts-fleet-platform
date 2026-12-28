// Measure the isolated build once, then invoke the real CLI against those
// measurements in a fresh database. Neither run grants hosted/live credit.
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
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";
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
async function runEntryPoint(approvedScope, cut = false) {
  const path = cut ? "cut-scope.json" : "scope.json";
  save(path, approvedScope);
  const outcome = await run(
    process.execPath,
    [
      "tests/e2e/voice-audio/run.mjs",
      ...["--candidate", candidateSha, "--profile", approvedScope.profile],
      ...["--control", `${evidence}/control.json`],
      ...["--scope", `${evidence}/${path}`],
    ],
    { env: { ...env, VOICE_COMPOSE_FAULT: cut ? "cut_return" : "" } },
  ).then(
    ({ stdout }) => ({ exitCode: 0, stdout }),
    ({ code, stdout }) => ({ exitCode: code, stdout }),
  );
  return { exitCode: outcome.exitCode, ...JSON.parse(outcome.stdout) };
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
let entryPoint = null;
let negative = null;
if (Object.values(checks).every(Boolean)) {
  const measured = Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [name, field.value]),
  );
  const frozen = {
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
  entryPoint = await runEntryPoint(frozen);
  save("positive.json", entryPoint);
  if (
    entryPoint.results.passed.some((s) => s.id === "sip_basic") &&
    entryPoint.cleanup.every((s) => s.status === "released")
  ) {
    negative = await runEntryPoint(
      { ...frozen, runNamespaceHash: randomBytes(32).toString("hex") },
      true,
    );
  }
}
const after = await inventory();
const media =
  entryPoint && `${env.VOICE_COMPOSE_LOGS}/call-${entryPoint.runId}/media.json`;
checks.pinned =
  entryPoint?.stages.map((s) => s.id).join() === STAGES.join() &&
  entryPoint.stages.every((s) => s.status === "acquired") &&
  entryPoint.cleanup.length === 4 &&
  entryPoint.cleanup.every((s) => s.status === "released");
const bookingLog = (name) => {
  const path =
    entryPoint &&
    `${env.VOICE_COMPOSE_LOGS}/call-${entryPoint.runId}/${name}.json`;
  return path && existsSync(path) ? JSON.parse(read(path)) : null;
};
const booking = bookingLog("booking");
const dispatch = bookingLog("dispatch");
const recorded = booking?.booking === "passed";
const offered = dispatch?.result?.status === "passed";
const passed = [SMOKE_STEP_IDS[0]];
if (recorded) passed.push(SMOKE_STEP_IDS[1]);
if (offered) passed.push(SMOKE_STEP_IDS[2]);
const blocked = SMOKE_STEP_IDS.filter((id) => !passed.includes(id)).map(
  (id) => ({
    id,
    reason:
      SMOKE_STEP_IDS.indexOf(id) < 3
        ? "missing_recording_proof"
        : "live_not_authorized",
  }),
);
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
const effects = {
  orders: 1,
  jobs: Number(offered),
  assignments: Number(offered),
  tasks: Number(offered),
  dispatch: 1,
  receipts: 1,
  consumed: 1,
};
// A blocked diagnostic must still show the original pending request.
// A pass needs the actual offer and closure verified on that receipt.
const offer = dispatch?.offer;
checks.confirmedBooking = Boolean(
  booking?.receivedFrames > 0 &&
  booking.decision === "confirm" &&
  booking.receipt === "succeeded" &&
  booking.command &&
  booking.work &&
  booking.uaToPbx?.lostPackets === 0 &&
  booking.pbxToUa?.lostPackets === 0 &&
  Object.keys(effects).every((key) => booking.before?.[key] === 0) &&
  isDeepStrictEqual(dispatch?.effects, effects) &&
  (recorded
    ? booking.closure && dispatch.closure === booking.closure
    : booking.booking === "blocked") &&
  (offered
    ? dispatch.closure &&
      dispatch.settlement?.recording === "completed" &&
      dispatch.settlement.dispatch === "completed" &&
      dispatch.settlement.order_bound &&
      offer?.receipt_sha256 === booking.command &&
      offer.work_sha256 === booking.work &&
      offer.order_sha256 === booking.order &&
      offer.confirmation_sha256 === booking.confirmation &&
      offer.job_sha256 &&
      offer.task_sha256 &&
      offer.assignment_sha256
    : dispatch.result?.status === "blocked" &&
      dispatch.result.reason === "missing_recording_proof" &&
      dispatch.settlement?.dispatch === "pending" &&
      !offer),
);
const cutMedia =
  negative && `${env.VOICE_COMPOSE_LOGS}/call-${negative.runId}/media.json`;
checks.truncated =
  negative?.exitCode === 1 &&
  negative.runId !== entryPoint.runId &&
  negative.candidateSha === candidateSha &&
  negative.firstFailure?.stepId === "sip_basic" &&
  negative.firstFailure.error?.code === "return_truncated" &&
  negative.cleanup.length === 4 &&
  negative.cleanup.every((s) => s.status === "released") &&
  existsSync(cutMedia) &&
  JSON.parse(read(cutMedia)).cutReturn === true;
checks.nothingWrittenToStdout = stdoutWrites === 0;
checks.nothingLeftAtTheEnd = isDeepStrictEqual(before, after);
checks.noSecretInEvidence = filesWithSecrets(evidence).length === 0;
save("receipt.json", {
  startedAt,
  finishedAt: new Date().toISOString(),
  candidateSha,
  environment: "isolated containers on the development VM",
  checks,
  fields,
  stageMs: lifecycle.ms,
  inventory: { before, afterLifecycle, after },
  entryPoint,
  negative,
});
const failed = Object.keys(checks).filter((name) => !checks[name]);
console.log(
  JSON.stringify(
    {
      failed,
      missing,
      acquire: lifecycle.firstFailure,
      formal: entryPoint?.firstFailure,
      cut: negative?.firstFailure,
    },
    null,
    2,
  ),
);
process.exitCode = failed.length ? 1 : 0;
