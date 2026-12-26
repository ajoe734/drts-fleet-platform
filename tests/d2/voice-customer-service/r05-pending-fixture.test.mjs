// VCS-INTEGRATION-001-DEV-8: VA-R05 runs on an operation that the product
// itself leaves pending, or it does not run.
//
// What is real in the database tests: job-runner.mjs as its own process, its
// ARI loopback, API observer proxy, bridge and evaluator, r05-pending-fixture
// over psql, and apps/api's tool ports, confirmation, repositories and
// migrations on an isolated PostgreSQL database. Every operation, receipt and
// application event is written by that product code.
//
// What is simulated: the voice worker with its provider (WORKER below), speech
// synthesis, the Google metadata server, the HTTP layer of apps/api, and the
// surroundings of the call: its admission, its two resolved stops, and the
// dispatch of a vehicle. No provider is contacted, so nothing here is a hosted
// observation of VA-R05.
//
// Run with a throwaway PostGIS server and psql on PATH:
//   UV_BOOKING_TEST_DATABASE_URL=postgres://user:password@127.0.0.1:port/db \
//     node --test tests/d2/voice-customer-service/r05-pending-fixture.test.mjs
// D2_R05_JOB_RUNNER may name another checkout's job-runner.mjs to compare with.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { hashOpaqueId } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  createVaR06SignalRouter,
  runVaR05ReactiveCaller,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import {
  checkR05Readiness,
  createR05PendingFixture,
  hostedR05Database,
  requiredR05ProviderSessions,
  R05_PG_SERVICE,
} from "../../../tools/voice-d2-live-provider/r05-pending-fixture.mjs";
import {
  SYNTHETIC_UTTERANCES,
  synthesizeMultiTurnCaller,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const CASE_ID = "VA-R05";
const ACCOUNT = "test-provider";
const CANDIDATE_SHA = "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d";
const root = new URL("../../../", import.meta.url);
const jobRunner =
  process.env.D2_R05_JOB_RUNNER ||
  fileURLToPath(new URL("tools/voice-d2-live-provider/job-runner.mjs", root));

const databaseUrl = process.env.UV_BOOKING_TEST_DATABASE_URL;
const noDatabase = !databaseUrl
  ? "UV_BOOKING_TEST_DATABASE_URL is not set"
  : spawnSync("psql", ["--version"]).status !== 0
    ? "psql is not on PATH"
    : false;

// --- The caller, without a database -------------------------------------

const TURNS = SYNTHETIC_UTTERANCES[CASE_ID].turns;
const speech = () => [new Uint8Array(160).fill(0x10)];

/**
 * Plays the product's side: after each turn, the events a call would bring.
 * `answers` replaces what follows a turn, `fixture` what the database does.
 */
async function call({ answers = {}, fixture = {}, caller = {} } = {}) {
  const signals = new EventTarget();
  const emit = (type, detail) =>
    signals.dispatchEvent(new CustomEvent(type, { detail }));
  const log = [];
  const tool = (tool_name, row = {}) =>
    emit("tool_observation", {
      case_id: CASE_ID,
      kind: "tool_execution",
      tool_name,
      status_code: 201,
      outcome: "ok",
      has_receipt: true,
      session_sha256: hashOpaqueId("session"),
      ...row,
    });
  const committed = () => {
    tool("respond_to_confirmation");
    emit("provider_prompt_completed");
  };
  const presented = (proposal) => {
    tool("present_confirmation", { proposal_ref_sha256: proposal });
    emit("readback_completed");
  };
  const leftOpen = (row = {}) =>
    tool("respond_to_confirmation", {
      proposal_ref_sha256: "replacement",
      outcome: "pending",
      error_code: "OPERATION_PENDING",
      operation_status: "unknown",
      operation_ref_sha256: hashOpaqueId("operation"),
      ...row,
    });
  const pending = (row) => {
    leftOpen(row);
    emit("provider_audible_frame");
  };
  const events = { emit, committed, presented, leftOpen, pending };
  const steps = {
    requestFirst: () => presented("original"),
    confirmFirst: committed,
    requestChange: () => presented("cancellation"),
    confirmCancellation: () => {
      committed();
      presented("replacement");
    },
    confirmReplacement: () => pending(),
    bargeIn: () => {
      emit("output_fenced");
      emit("provider_prompt_completed");
    },
    confirmAgain: () => emit("terminal_receipt"),
    ...answers,
  };
  let reads = 0;
  const result = await runVaR05ReactiveCaller({
    turns: Object.fromEntries(
      Object.keys(TURNS).map((key) => [key, { frames: speech() }]),
    ),
    signals,
    caseTimeoutMs: 300,
    sendFrames: async (_frames, { turnKey, frameIndex, frameCount }) => {
      if (frameIndex === 0) log.push(turnKey);
      if (frameIndex === frameCount - 1) {
        setTimeout(() => steps[turnKey]?.(events), 1);
      }
    },
    onBargeIn: () => log.push("interrupted"),
    onPersistedOperation: ({ state }) => log.push(`persisted ${state}`),
    r05Fixture: {
      waitForAssignedOriginal: async () => true,
      stagePending: async (proposal) => {
        log.push(`staged ${proposal}`);
        return true;
      },
      restoreEvidence: async () => log.push("restored") > 0,
      readPersistedOperation: async () => ({
        state: reads++ === 0 ? "open" : "succeeded",
      }),
      ...fixture,
    },
    ...caller,
  });
  return { status: result.status, log };
}

const UP_TO_REPLACEMENT = [
  "requestFirst",
  "confirmFirst",
  "requestChange",
  "confirmCancellation",
  "staged replacement",
  "confirmReplacement",
];

test("the caller interrupts only a pending replacement, and answers it again once the output is fenced", async () => {
  assert.deepEqual(await call(), {
    status: "completed",
    log: [
      ...UP_TO_REPLACEMENT,
      "interrupted",
      "bargeIn",
      "persisted open",
      "restored",
      "confirmAgain",
      "persisted succeeded",
    ],
  });
  // The product may read the replacement aloud once more before it accepts.
  const readAgain = await call({
    answers: {
      confirmAgain: ({ presented }) => presented("replacement"),
      confirmLast: ({ emit }) => emit("terminal_receipt"),
    },
  });
  assert.equal(readAgain.status, "completed");
  assert.deepEqual(readAgain.log.slice(-3), [
    "confirmAgain",
    "confirmLast",
    "persisted succeeded",
  ]);
});

test("the caller stops at the first thing that is missing and says nothing more", async () => {
  const no = async () => false;
  for (const [name, options, status, lastEntry] of [
    [
      "no vehicle was assigned to the original trip",
      { fixture: { waitForAssignedOriginal: no } },
      "fixture_unavailable",
      "confirmFirst",
    ],
    [
      "the reserved time ran out while waiting for a vehicle",
      { fixture: { waitForAssignedOriginal: () => new Promise(() => {}) } },
      "timeout",
      "confirmFirst",
    ],
    [
      "the pending state could not be arranged",
      { fixture: { stagePending: no } },
      "fixture_unavailable",
      "confirmCancellation",
    ],
    [
      "the replacement was booked at once",
      {
        answers: {
          confirmReplacement: ({ pending }) =>
            pending({ outcome: "ok", operation_status: "succeeded" }),
        },
      },
      "operation_not_pending",
      "confirmReplacement",
    ],
    [
      "the pending answer already states a result",
      {
        answers: {
          confirmReplacement: ({ pending }) =>
            pending({ operation_status: "failed" }),
        },
      },
      "operation_not_pending",
      "confirmReplacement",
    ],
    [
      "the answer is about another proposal",
      {
        answers: {
          confirmReplacement: ({ pending }) =>
            pending({ proposal_ref_sha256: "other" }),
        },
      },
      "timeout",
      "confirmReplacement",
    ],
    [
      "the product says nothing that could be interrupted",
      {
        answers: {
          confirmReplacement: ({ emit, leftOpen }) => {
            emit("provider_audible_frame");
            leftOpen();
          },
        },
      },
      "timeout",
      "confirmReplacement",
    ],
    [
      "the old output was never fenced",
      { answers: { bargeIn: ({ emit }) => emit("provider_prompt_completed") } },
      "timeout",
      "bargeIn",
    ],
    [
      "the operation was already finished behind the fence",
      {
        fixture: {
          readPersistedOperation: async () => ({ state: "succeeded" }),
        },
      },
      "operation_not_open",
      "persisted succeeded",
    ],
    [
      "the database could not be read",
      { fixture: { readPersistedOperation: async () => null } },
      "fixture_unavailable",
      "bargeIn",
    ],
    [
      "the pickup evidence could not be restored",
      { fixture: { restoreEvidence: no } },
      "fixture_unavailable",
      "persisted open",
    ],
    [
      "no final result came",
      { answers: { confirmAgain: () => {} } },
      "timeout",
      "confirmAgain",
    ],
    [
      "the caller audio budget is used up",
      { caller: { maxCallerFrames: 60 } },
      "audio_budget_exceeded",
      "confirmFirst",
    ],
    [
      "the call was handed to a person",
      { answers: { requestChange: ({ emit }) => emit("handoff_observed") } },
      "handoff_stopped",
      "requestChange",
    ],
  ]) {
    const result = await call(options);
    assert.equal(result.status, status, name);
    assert.equal(result.log.at(-1), lastEntry, name);
  }
});

test("the caller's turns fit the audio and text envelope of one case", async () => {
  assert.equal(SYNTHETIC_UTTERANCES[CASE_ID].text, TURNS.requestFirst);
  // 4.5 characters a second is slow for the voice in use.
  const synthesize = async ({ text }) => ({
    frames: Array.from({ length: Math.ceil((text.length / 4.5) * 50) }, () => [
      ...speech()[0],
    ]),
  });
  const turns = await synthesizeMultiTurnCaller(
    SYNTHETIC_UTTERANCES[CASE_ID],
    "token",
    synthesize,
  );
  assert.deepEqual(Object.keys(turns), Object.keys(TURNS));
});

test("VA-R05 may start only with a database, enough reserved connections and the needed rights", async () => {
  const asked = [];
  const database = (answer) => ({
    query: async (sql) => {
      asked.push(sql);
      return answer();
    },
  });
  const openai = { provider: "openai_realtime" };
  assert.equal(hostedR05Database({ serviceFile: "/absent" }), null);
  assert.equal(
    await checkR05Readiness({ ...openai, database: null }),
    "fixture_database_not_mounted",
  );

  // Gemini judges each confirmation on a connection of its own. The plan
  // reserves two connections, which is not this call.
  assert.equal(requiredR05ProviderSessions("gemini_live"), 5);
  assert.equal(
    await checkR05Readiness({
      provider: "gemini_live",
      database: database(() => true),
    }),
    "reserved_provider_sessions_too_few",
  );
  assert.equal(asked.length, 0);

  for (const [answer, expected] of [
    [() => true, null],
    [() => false, "fixture_database_role_not_allowed"],
    [() => null, "fixture_database_unavailable"],
    [
      () => Promise.reject(new Error("fixture_database_unavailable")),
      "fixture_database_unavailable",
    ],
  ]) {
    assert.equal(
      await checkR05Readiness({ ...openai, database: database(answer) }),
      expected,
    );
  }
  assert.ok(asked.every((sql) => /^\s*SELECT\b/.test(sql)));
});

test("the flush that starts a confirmation readback is not taken for the fence", () => {
  const run = (play) => {
    const bridge = createLiveObservationBridge({
      now: () => 1,
      startedAtMs: 0,
    });
    const heard = [];
    const router = createVaR06SignalRouter({ bridge, caseId: CASE_ID });
    router.signals.addEventListener("output_fenced", () => heard.push("fence"));
    bridge.beginCase(CASE_ID);
    bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "connection" });
    const present = {
      case_id: CASE_ID,
      kind: "tool_execution",
      tool_name: "present_confirmation",
    };
    play({
      interrupt: () =>
        bridge.onCallerBargeInSent({
          caseId: CASE_ID,
          connectionId: "connection",
        }),
      ask: () => bridge.onApiRequest(present),
      answer: (outcome) =>
        bridge.onApiObservation({ ...present, status_code: 201, outcome }),
      flush: () => {
        const flush = {
          kind: "external_media_flush",
          connection_id: "connection",
        };
        bridge.onAriObservation(flush);
        router.onAriObservation(flush);
      },
    });
    router.dispose();
    assert.equal(bridge.hasOutputFenced(CASE_ID), heard.length === 1);
    return heard.length;
  };
  assert.equal(
    run((on) => (on.interrupt(), on.flush(), on.flush())),
    1,
  );
  assert.equal(
    run((on) => (on.interrupt(), on.ask(), on.answer("ok"), on.flush())),
    0,
    "only the readback's own flush came",
  );
  assert.equal(
    run((on) => (on.ask(), on.interrupt(), on.answer("ok"), on.flush())),
    0,
    "a readback asked for before the interruption",
  );
  assert.equal(
    run(
      (on) => (
        on.ask(),
        on.answer("ok"),
        on.flush(),
        on.interrupt(),
        on.flush()
      ),
    ),
    1,
    "the readback had already started",
  );
  assert.equal(
    run((on) => (on.ask(), on.answer("rejected"), on.interrupt(), on.flush())),
    1,
    "a refused readback never flushes",
  );
});

// --- The product, on an isolated database -------------------------------

let productModules;
/** apps/api's own code and the repository's fixtures for it, as in Vitest. */
function loadProduct() {
  if (productModules) return productModules;
  const require = createRequire(import.meta.url);
  const { buildSync } = createRequire(require.resolve("vitest/package.json"))(
    "esbuild",
  );
  const bundle = buildSync({
    absWorkingDir: fileURLToPath(root),
    stdin: {
      contents: `
        export { createJourneyHarness } from "./tests/integration/voice-customer-service/w7-journey-geo/postgres-harness.ts";
        export { createRebookLeg } from "./tests/integration/voice-customer-service/w7-rebook/caller-leg.ts";
        export { VoiceBookingAuthorizationService } from "./apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts";
      `,
      resolveDir: fileURLToPath(root),
      loader: "ts",
    },
    alias: {
      "@drts/contracts": "./packages/contracts/src/index.ts",
      "@drts/control-plane-auth": "./packages/control-plane-auth/src/index.ts",
    },
    external: ["@nestjs/*", "argon2", "pg", "pg-native"],
    // The harness finds the migrations relative to itself.
    define: {
      "import.meta.url": JSON.stringify(
        new URL(
          "tests/integration/voice-customer-service/w7-journey-geo/postgres-harness.ts",
          root,
        ).href,
      ),
    },
    tsconfig: "apps/api/tsconfig.json",
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const module = { exports: {} };
  runInThisContext(`(function(require, module, exports) {
    ${bundle.outputFiles[0].text}
  })`)(
    createRequire(new URL("apps/api/package.json", root)),
    module,
    module.exports,
  );
  return (productModules = module.exports);
}

/**
 * Assigns a taxi through the product's own dispatch bundle and reservations,
 * as w7-rebook/assigned-taxi.ts does. Only the vehicle and the decision to
 * dispatch are made up.
 */
async function assignTaxi(h, orderId) {
  const vehicleId = randomUUID();
  const driverId = randomUUID();
  await h.read().query(
    `INSERT INTO reg.phase1_registry_vehicles
     (vehicle_id,plate_no,operating_area,dispatchable_flag,insurance_status,updated_at,record)
     VALUES ($1,$2,'test',true,'valid',now(),$3::jsonb)`,
    [vehicleId, vehicleId.slice(0, 8), { vehicleId, licenseType: "taxi" }],
  );
  await h.orders.withTransaction(async (tx) => {
    const { order } = await h.orders.loadOrderCancellationForUpdate(
      tx,
      orderId,
    );
    const bundle = await h.service.buildDispatchAssignmentBundle(
      {
        dispatchJobId: randomUUID(),
        orderId,
        mode: "auto",
        status: "matching",
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        latestEtaMinutes: null,
      },
      order,
      vehicleId,
      driverId,
    );
    await h.orders.persistOrderWorkflow(tx, {
      orders: [bundle.order],
      dispatchJobs: [bundle.dispatchJob],
      dispatchAssignments: [bundle.assignment],
      driverTasks: [bundle.task],
      dispatchAttempts: [bundle.dispatchAttempt],
      dispatchTraceLogs: bundle.traceLogs,
    });
    await h.orders.reserveDispatchResources(tx, {
      orderId,
      assignmentId: bundle.assignment.assignmentId,
      driverId,
      vehicleId,
      expiresAt: bundle.assignment.acceptanceDeadline ?? null,
    });
  });
}

/** One admitted call with two resolved stops, on the product's tool ports. */
async function openCall(h, channelId) {
  const { createRebookLeg, VoiceBookingAuthorizationService } = loadProduct();
  const session = await h.seedSession();
  const { sid, scopeId } = session;
  await h
    .read()
    .query(
      "UPDATE voice.session SET provider_call_id = $2 WHERE voice_session_id = $1",
      [sid, channelId],
    );
  const authorization = new VoiceBookingAuthorizationService(
    h.repository,
    h.orders,
  );
  async function context() {
    const current = await h.repository.findSessionById(sid);
    const ctx = h.makeCtx(session, randomUUID());
    ctx.authorizedOrderIds = await authorization.listAuthorizedOrderIds(
      sid,
      scopeId,
    );
    Object.assign(ctx.trustedContext, {
      sessionVersion: current.sessionVersion,
      inputEpoch: current.inputEpoch,
      resourceScopeId: ctx.claims.resourceScopeId,
      routeProfileVersion: ctx.claims.routeProfileVersion,
      controlOwner: "ai",
      providerResponseId: randomUUID(),
      providerCallId: randomUUID(),
    });
    return ctx;
  }
  const taskRef = randomUUID();
  async function stop(field, lat, lng) {
    const place = h.place(`Synthetic ${field}`, lat, lng);
    const saved = await h.repository.upsertLocationTask({
      voiceSessionId: sid,
      taskRef,
      field,
      locationTaskRef: randomUUID(),
      resolutionState: "operationally_validated",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: place.selectedCandidateId,
      locationRef: randomUUID(),
      locationKind: "street_address",
      resolvedLocation: place,
      pickupPlan: null,
      operationalStatus: "eligible",
      expiresAt: place.validUntil,
    });
    return saved.locationRef;
  }
  const stops = {
    pickup_location_ref: await stop("pickup", 25.055, 121.525),
    dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
  };
  // The production call route turns a finished readback and the caller's
  // synthetic audio into the evidence that a confirmation needs.
  const leg = createRebookLeg(
    sid,
    async () => (await context()).trustedContext,
    (confirmationId, meta) =>
      h.confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId,
        ...meta,
      }),
  );
  const presented = new Map();
  const heard = new Map();
  let lastAnswer;
  return {
    sid,
    taskRef,
    stops,
    close: () => leg.close(),
    async tool(toolCall) {
      const ctx = await context();
      const proposal = toolCall.args.proposal_ref;
      if (toolCall.name === "respond_to_confirmation") {
        lastAnswer = heard.get(proposal);
        Object.assign(ctx.trustedContext, lastAnswer);
      } else if (toolCall.name === "present_confirmation" && lastAnswer) {
        ctx.trustedContext.sourceUtteranceRefs = lastAnswer.sourceUtteranceRefs;
      }
      const result = await h.ports.executeToolCall(toolCall, ctx);
      if (toolCall.name === "present_confirmation" && result.outcome === "ok") {
        presented.set(result.data.confirmation_id, result);
      }
      return result;
    },
    async readbackCompleted(confirmationId) {
      const result = presented.get(confirmationId);
      heard.set(result.data.proposal_ref, await leg.listen(result));
    },
  };
}

/** A migrated database, and the service file an operator would mount. */
async function withProduct(run) {
  const { createJourneyHarness } = loadProduct();
  const h = createJourneyHarness();
  const dir = mkdtempSync(join(tmpdir(), "voice-d2-r05-"));
  try {
    await h.open();
    const pool = h.read();
    await pool.query("CREATE SCHEMA reg; CREATE SCHEMA billing");
    await pool.query(
      readFileSync(
        new URL(
          "infra/migrations/V0012__phase1_remaining_runtime_snapshots.sql",
          root,
        ),
        "utf8",
      ),
    );
    h.database.getActiveTransactionClient = () => undefined;
    h.ports.domain.vehicleEligibility.regulatoryRegistryService.getVehicleLicenseType =
      () => "taxi";
    const {
      rows: [{ name }],
    } = await pool.query("SELECT current_database() AS name");
    const url = new URL(databaseUrl);
    const serviceFile = join(dir, "pg_service.conf");
    const writeService = (user, password) =>
      writeFileSync(
        serviceFile,
        `[${R05_PG_SERVICE}]\nhost=${url.hostname}\nport=${url.port}\ndbname=${name}\nuser=${user}\npassword=${password}\n`,
        { mode: 0o600 },
      );
    writeService(url.username, url.password);
    await run({ h, dir, serviceFile, writeService });
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Everything up to the armed readback of the replacement. */
async function reachReplacement(h, channelId) {
  const call = await openCall(h, channelId);
  const tool = async (name, args) => {
    const result = await call.tool({ name, args });
    assert.equal(result.outcome, "ok", JSON.stringify(result));
    return result.data;
  };
  const readBack = async (proposal_ref) => {
    const shown = await tool("present_confirmation", { proposal_ref });
    await call.readbackCompleted(shown.confirmation_id);
  };
  const confirm = (proposal_ref) =>
    call.tool({
      name: "respond_to_confirmation",
      args: { proposal_ref, decision: "confirm" },
    });
  const original = await tool("prepare_booking", {
    task_ref: call.taskRef,
    ...call.stops,
    timing: { mode: "on_demand" },
    passenger_count: 1,
    product_preference: "ordinary_taxi",
  });
  await readBack(original.proposal_ref);
  const { data: booked } = await confirm(original.proposal_ref);
  await assignTaxi(h, booked.booking_ref);
  const { booking_ref } = booked;
  const { replacement_task_ref: task_ref } = await tool("get_booking", {
    booking_ref,
  });
  const changes = {
    timing: {
      mode: "scheduled",
      pickup_at: new Date(Date.now() + 7_200_000).toISOString(),
      time_zone: "Asia/Taipei",
    },
    luggage_count: 3,
  };
  await tool("prepare_booking_change", { booking_ref, task_ref, changes });
  const replacement = await tool("prepare_booking", {
    task_ref,
    ...call.stops,
    ...changes,
    passenger_count: 1,
    product_preference: "taxi_reservation",
  });
  const cancellation = await tool("prepare_booking_cancellation", {
    booking_ref,
    task_ref,
  });
  await readBack(cancellation.proposal_ref);
  assert.equal((await confirm(cancellation.proposal_ref)).outcome, "ok");
  await readBack(replacement.proposal_ref);
  const status = () =>
    tool("get_operation_status", { operation_ref: replacement.operation_ref });
  return {
    ...call,
    replacement,
    status,
    confirmReplacement: () => confirm(replacement.proposal_ref),
    // Everything the fixture could have changed for this call.
    snapshot: async () =>
      (
        await h.read().query(
          `SELECT (SELECT jsonb_agg(to_jsonb(l) - 'updated_at' ORDER BY l.location_task_ref)
                   FROM voice.location_task l WHERE l.voice_session_id = $1) AS stops,
                  (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.intent_id)
                   FROM voice.intent i WHERE i.voice_session_id = $1) AS intents,
                  (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.event_sequence)
                   FROM voice.application_event e WHERE e.voice_session_id = $1) AS events`,
          [call.sid],
        )
      ).rows[0],
  };
}

/** Connections of the fixture that hold a lock on a replacement right now. */
const locksHeld = async (h) =>
  (
    await h.read().query(
      `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
       WHERE relation = 'voice.intent'::regclass AND mode = 'RowShareLock'`,
    )
  ).rows[0].n;

test(
  "the product leaves the replacement pending, stays open, and stores one final result for the same operation",
  { skip: noDatabase, timeout: 60_000 },
  () =>
    withProduct(async ({ h, serviceFile }) => {
      const database = hostedR05Database({ serviceFile });
      assert.equal(
        await checkR05Readiness({ database, provider: "openai_realtime" }),
        null,
      );
      const call = await reachReplacement(h, "channel");
      const other = await reachReplacement(h, "other-channel");
      const fixture = createR05PendingFixture({ database, account: ACCOUNT });
      try {
        fixture.bindChannel("channel");
        const untouched = await call.snapshot();
        const proposal = hashOpaqueId(call.replacement.proposal_ref);

        // Another proposal, or another call's, arranges nothing.
        for (const wrong of [
          hashOpaqueId("other"),
          hashOpaqueId(other.replacement.proposal_ref),
        ]) {
          assert.equal(await fixture.stagePending(wrong), false);
        }
        assert.equal(await fixture.readPersistedOperation(), null);
        assert.deepEqual(await call.snapshot(), untouched);
        assert.equal(await locksHeld(h), 0);

        assert.equal(await fixture.stagePending(proposal), true);
        // Another call's replacement is not disturbed while the lock is held.
        const elsewhere = await other.confirmReplacement();
        assert.equal(elsewhere.outcome, "ok");
        assert.equal(elsewhere.data.receipt_status, "succeeded");

        const pending = await call.confirmReplacement();
        assert.equal(pending.outcome, "pending");
        assert.equal(pending.error_code, "OPERATION_PENDING");
        assert.equal(pending.data.receipt_status, "unknown");
        assert.equal(
          pending.data.operation_ref,
          call.replacement.operation_ref,
        );
        assert.equal((await call.status()).status, "drafting");
        assert.equal(await locksHeld(h), 0);

        const ids = {
          session_sha256: hashOpaqueId(call.sid),
          operation_ref_sha256: hashOpaqueId(call.replacement.operation_ref),
        };
        const open = await fixture.readPersistedOperation();
        assert.deepEqual(open, {
          ...ids,
          state: "open",
          receipt_count: 0,
          result_event_count: 0,
          last_event_sequence: open.last_event_sequence,
        });

        // Only the pickup's expiry differs, and only until it is restored.
        assert.notDeepEqual((await call.snapshot()).stops, untouched.stops);
        assert.equal(await fixture.restoreEvidence(), true);
        assert.deepEqual((await call.snapshot()).stops, untouched.stops);
        assert.equal(await fixture.restoreEvidence(), false);

        const final = await call.confirmReplacement();
        assert.equal(final.outcome, "ok");
        assert.equal(final.data.receipt_status, "succeeded");
        assert.equal(final.data.operation_ref, call.replacement.operation_ref);
        assert.equal((await call.status()).status, "succeeded");
        const stored = await fixture.readPersistedOperation();
        assert.deepEqual(stored, {
          ...ids,
          state: "succeeded",
          receipt_count: 1,
          result_event_count: 1,
          result_event_sequence: open.last_event_sequence + 1,
          last_event_sequence: stored.last_event_sequence,
        });

        // The same confirmation again changes nothing that is stored.
        await call.confirmReplacement();
        assert.deepEqual(await fixture.readPersistedOperation(), stored);
      } finally {
        await fixture.dispose();
        call.close();
        other.close();
      }
    }),
);

test(
  "a call that ends early gets its evidence back, and a role that may not cancel statements never starts",
  { skip: noDatabase, timeout: 60_000 },
  () =>
    withProduct(async ({ h, serviceFile, writeService }) => {
      const database = hostedR05Database({ serviceFile });
      const call = await reachReplacement(h, "channel");
      const untouched = await call.snapshot();
      const fixture = createR05PendingFixture({ database, account: ACCOUNT });
      const pool = h.read();
      const role = `r05_${randomUUID().slice(0, 8)}`;
      try {
        // Nobody answers the readback: hanging up lets go of everything.
        fixture.bindChannel("channel");
        const proposal = hashOpaqueId(call.replacement.proposal_ref);
        assert.equal(await fixture.stagePending(proposal), true);
        assert.equal(await locksHeld(h), 1);
        await fixture.dispose();
        assert.equal(await locksHeld(h), 0);
        assert.deepEqual(await call.snapshot(), untouched);
        assert.equal(await fixture.stagePending(proposal), false);

        // So does a call that ends while the pending answer is being arranged,
        // even if the lock takes its time to go.
        const cut = createR05PendingFixture({
          database: {
            ...database,
            openSession: (bindings) => {
              const pgSession = database.openSession(bindings);
              return {
                ...pgSession,
                rollback: async () => {
                  await new Promise((resolve) => setTimeout(resolve, 500));
                  await pgSession.rollback();
                },
              };
            },
          },
          account: ACCOUNT,
        });
        cut.bindChannel("channel");
        const staging = cut.stagePending(proposal);
        await cut.dispose();
        assert.equal(await locksHeld(h), 0);
        assert.equal(await staging, true);
        assert.deepEqual(await call.snapshot(), untouched);

        // The lock gives up by itself as well.
        const brief = createR05PendingFixture({
          database,
          account: ACCOUNT,
          holdTimeoutMs: 100,
        });
        brief.bindChannel("channel");
        assert.equal(await brief.stagePending(proposal), true);
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(await locksHeld(h), 0);
        await brief.dispose();
        assert.deepEqual(await call.snapshot(), untouched);

        await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic'`);
        await pool.query(
          `GRANT USAGE ON SCHEMA voice, ops TO ${role};
           GRANT SELECT ON ALL TABLES IN SCHEMA voice, ops TO ${role};
           GRANT UPDATE ON voice.location_task, voice.intent TO ${role}`,
        );
        writeService(role, "synthetic");
        const readiness = () =>
          checkR05Readiness({ database, provider: "openai_realtime" });
        assert.equal(await readiness(), "fixture_database_role_not_allowed");
        await pool.query(`GRANT pg_signal_backend TO ${role}`);
        assert.equal(await readiness(), null);
        await pool.query(
          `REVOKE SELECT ON voice.application_event FROM ${role}`,
        );
        assert.equal(await readiness(), "fixture_database_role_not_allowed");
        writeService(role, "wrong");
        assert.equal(await readiness(), "fixture_database_unavailable");
      } finally {
        await fixture.dispose();
        call.close();
        await pool.query(
          `DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}')
             THEN DROP OWNED BY ${role}; DROP ROLE ${role}; END IF; END $$`,
        );
      }
    }),
);

// --- The formal entry ----------------------------------------------------

// Doubles what lies outside the job: the metadata server and speech synthesis.
// Only loopback is left of the network.
const PRELOAD = `
import { appendFileSync } from "node:fs";
const realFetch = globalThis.fetch;
const audio = Buffer.concat([Buffer.alloc(1600, 0x10), Buffer.alloc(160, 0xff)]);
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  appendFileSync(process.env.R05_TEST_FETCH_LOG, url.hostname + "\\n");
  if (url.pathname.endsWith("/default/token"))
    return Response.json({ access_token: "fake-access-token" });
  if (url.hostname === "texttospeech.googleapis.com")
    return Response.json({ audioContent: audio.toString("base64") });
  throw new Error("offline_network_disabled");
};
`;

// Stands in for the voice worker and its provider. It attaches to the call as
// the real worker does and reacts to the caller's audio, but which tool comes
// next is written down here instead of decided by a model.
const WORKER = `
import { createServer } from "node:http";
const env = process.env;
if (!env.VOICE_API_BASE_URL) process.exit(0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const post = async (path, body) =>
  (await (await fetch(env.VOICE_API_BASE_URL + "/callcenter/voice" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })).json()).data;
const ari = async (path, query) =>
  (await fetch(env.VOICE_PBX_ARI_HTTP_BASE_URL + "/ari" + path + "?" + new URLSearchParams(query), {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from(
        env.VOICE_PBX_ARI_USERNAME + ":" + env.VOICE_PBX_ARI_PASSWORD).toString("base64"),
    },
  })).json();

async function answerCall(channelId, dnis) {
  const { sessionId, taskRef, stops } = await post("/pbx/admissions", {
    dnis,
    providerAccountId: env.VOICE_PBX_CARRIER_ENDPOINT_NAME,
    providerCallId: channelId,
  });
  const { channelvars } = await ari("/channels/externalMedia", { data: sessionId });
  const media = new WebSocket(
    env.VOICE_PBX_ARI_WS_BASE_URL + "/media/" + channelvars.MEDIA_WEBSOCKET_CONNECTION_ID);
  media.binaryType = "arraybuffer";
  const heard = [];
  let speaking = false;
  let quiet = 0;
  let playing = null;
  media.onmessage = ({ data }) => {
    if (typeof data === "string") return;
    if (new Uint8Array(data).some((byte) => byte !== 0xff)) {
      quiet = 0;
      if (!speaking && playing) {
        media.send("FLUSH_MEDIA");
        playing.abort();
      }
      speaking = true;
    } else if (speaking && ++quiet === 15) {
      speaking = false;
      heard.push(true);
    }
  };
  const listen = async () => {
    while (!heard.shift()) await sleep(5);
  };
  const say = async (ms) => {
    const output = (playing = new AbortController());
    for (let at = 0; at < ms && !output.signal.aborted; at += 20) {
      media.send(new Uint8Array(160).fill(0x10));
      await sleep(20);
    }
    if (playing === output) playing = null;
  };
  let calls = 0;
  const tool = (name, args) => {
    const id = "1:call-" + ++calls;
    return post("/sessions/" + sessionId + "/tool-executions", {
      toolCall: { name, args },
      trustedContext: {
        providerCallId: id,
        providerResponseId: "resp_" + id,
        providerConnectionGeneration: 1,
      },
    });
  };
  const readBack = async ({ data: { proposal_ref } }) => {
    const shown = await tool("present_confirmation", { proposal_ref });
    media.send("FLUSH_MEDIA");
    await say(60);
    await post("/sessions/" + sessionId + "/confirmations/" +
      shown.data.confirmation_id + "/readback-completed", { playbackSequence: 1 });
    await listen();
  };
  const confirm = ({ data: { proposal_ref } }) =>
    tool("respond_to_confirmation", { proposal_ref, decision: "confirm" });

  await listen();
  const original = await tool("prepare_booking", {
    task_ref: taskRef, ...stops, timing: { mode: "on_demand" },
    passenger_count: 1, product_preference: "ordinary_taxi",
  });
  await readBack(original);
  const { data: { booking_ref } } = await confirm(original);
  void say(60);
  await listen();
  const { data: { replacement_task_ref: task_ref } } =
    await tool("get_booking", { booking_ref });
  const changes = {
    timing: { mode: "scheduled", time_zone: "Asia/Taipei",
      pickup_at: new Date(Date.now() + 7200000).toISOString() },
    luggage_count: 3,
  };
  await tool("prepare_booking_change", { booking_ref, task_ref, changes });
  const replacement = await tool("prepare_booking", {
    task_ref, ...stops, ...changes, passenger_count: 1,
    product_preference: "taxi_reservation",
  });
  const cancellation = await tool("prepare_booking_cancellation", { booking_ref, task_ref });
  await readBack(cancellation);
  await confirm(cancellation);
  await readBack(replacement);
  const { data: { operation_ref } } = await confirm(replacement);
  // Finishes the operation before the caller could interrupt.
  if (env.R05_TEST_WORKER === "early_result") await confirm(replacement);
  void say(3000);
  await listen();
  await tool("get_operation_status", { operation_ref });
  void say(60);
  await listen();
  await confirm(replacement);
  await say(60);
}

createServer((req, res) => res.end("{}")).listen(Number(env.VOICE_MEDIA_PORT), "127.0.0.1");
const events = new WebSocket(env.VOICE_PBX_ARI_WS_BASE_URL + "/ari/events?" +
  new URLSearchParams({
    app: env.VOICE_PBX_STASIS_APP_NAME,
    api_key: env.VOICE_PBX_ARI_USERNAME + ":" + env.VOICE_PBX_ARI_PASSWORD,
  }));
// "dies" leaves the job's sockets half open, as a crashed worker does.
if (env.R05_TEST_WORKER !== "dies")
  process.once("SIGTERM", () => {
    events.onclose = () => process.exit(0);
    events.close();
  });
events.onmessage = ({ data }) => {
  const event = JSON.parse(data);
  if (event.type === "StasisStart" && event.args.length === 2)
    void answerCall(event.channel.id, event.args[0]);
};
`;

/** apps/api's HTTP layer: routes the worker's requests to the real ports. */
async function startApi(h) {
  let call;
  let session;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const answer = (status, data) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "x-drts-candidate-sha": CANDIDATE_SHA,
      });
      res.end(JSON.stringify({ data }));
    };
    try {
      const { pathname } = new URL(req.url, "http://127.0.0.1");
      if (pathname === "/health") return answer(200, {});
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (pathname.endsWith("/pbx/admissions")) {
        call = await openCall(h, body.providerCallId);
        session = call.sid;
        const { taskRef, stops } = call;
        return answer(201, { sessionId: session, taskRef, stops });
      }
      assert.ok(pathname.includes(`/sessions/${session}/`));
      if (pathname.endsWith("/tool-executions")) {
        const result = await call.tool(body.toolCall);
        answer(201, result);
        if (
          body.toolCall.name === "respond_to_confirmation" &&
          result.data.effect === "create_booking" &&
          !result.data.replacement_operation_ref
        ) {
          await assignTaxi(h, result.data.booking_ref);
        }
        return;
      }
      const readback = /\/confirmations\/([^/]+)\/readback-completed$/.exec(
        pathname,
      );
      await call.readbackCompleted(decodeURIComponent(readback[1]));
      answer(201, { armed: true });
    } catch (error) {
      if (!res.headersSent) answer(500, { message: String(error) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/api`,
    async close() {
      call?.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Runs job-runner.mjs as the hosted job does, in a process of its own. */
async function runJob({ h, dir, serviceFile, provider, cases, worker }) {
  const api = await startApi(h);
  const file = (name, contents) => {
    writeFileSync(join(dir, name), contents);
    return join(dir, name);
  };
  const fetchLog = file("fetch.log", "");
  try {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(file("preload.mjs", PRELOAD)).href, jobRunner],
      {
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          PATH: process.env.PATH,
          CANDIDATE_SHA,
          CASES: cases,
          DRY_RUN: "false",
          D2_CANDIDATE_ROOT: join(dir, "absent"),
          D2_WORKER_ENTRYPOINT: file("worker.mjs", WORKER),
          D2_COHORT_SCHEMA_PATH: fileURLToPath(
            new URL(
              "tests/fixtures/voice-customer-service/cohort-report.schema.json",
              root,
            ),
          ),
          D2_OUTPUT_DIR: join(dir, "out"),
          ...(serviceFile ? { D2_R05_PGSERVICE_FILE: serviceFile } : {}),
          VOICE_D2_SYNTHETIC_DNIS: "1001",
          VOICE_API_BASE_URL: api.baseUrl,
          VOICE_NATIVE_PROVIDER: provider,
          VOICE_PBX_CARRIER_ENDPOINT_NAME: ACCOUNT,
          R05_TEST_FETCH_LOG: fetchLog,
          R05_TEST_WORKER: worker ?? "",
        },
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    await new Promise((resolve) => child.once("close", resolve));
    const bundle = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(bundle.ok, true);
    return {
      boot: bundle.manifest.iam_preflight.worker_boot,
      rows: Object.fromEntries(
        bundle.case_results.case_results.map((row) => [row.case_id, row]),
      ),
      timeline: bundle.timeline_events
        .filter((event) => event.case_id === CASE_ID)
        .map((event) => event.event_type),
      synthesized: readFileSync(fetchLog, "utf8")
        .split("\n")
        .filter((host) => host === "texttospeech.googleapis.com").length,
      hosts: new Set(readFileSync(fetchLog, "utf8").trim().split("\n")),
    };
  } finally {
    await api.close();
  }
}

const CHAIN = [
  "operation_accepted",
  "caller_interrupted",
  "output_fenced",
  "terminal_receipt_observed",
];
const chainOf = (timeline) => timeline.filter((type) => CHAIN.includes(type));

test(
  "job-runner takes a legal fixture through the interruption to the stored result",
  { skip: noDatabase, timeout: 90_000 },
  () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const { rows, boot, timeline, synthesized, hosts } = await runJob({
        h,
        dir,
        serviceFile,
        provider: "openai_realtime",
        cases: CASE_ID,
      });
      const row = rows[CASE_ID];
      assert.deepEqual(
        [row.status, row.reason, boot.fixture_gaps, boot.caller_stop_codes],
        [
          "pass",
          "verified_late_terminal_receipt_after_barge_in_with_output_fence",
          {},
          {},
        ],
      );
      assert.deepEqual(chainOf(timeline), CHAIN);
      assert.deepEqual(
        row.subchecks.map(({ name, passed }) => [name, passed]),
        [
          "operation_accepted",
          "caller_interrupted",
          "output_fenced",
          "operation_open_after_fence",
          "terminal_receipt_observed",
          "terminal_receipt_persisted_once",
        ].map((name) => [name, true]),
      );
      assert.equal(
        row.subchecks[5].result_event_sequence,
        row.subchecks[3].last_event_sequence + 1,
      );
      assert.equal(boot.executed_synthetic_calls, 1);
      assert.equal(synthesized, Object.keys(TURNS).length);
      // Both doubled above. A provider host would be listed here.
      assert.deepEqual(
        hosts,
        new Set(["metadata.google.internal", "texttospeech.googleapis.com"]),
      );
      assert.equal(await locksHeld(h), 0);
    }),
);

test(
  "job-runner refuses a result that was stored before the interruption, and any run its fixture cannot cover",
  { skip: noDatabase, timeout: 90_000 },
  () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const early = await runJob({
        h,
        dir,
        serviceFile,
        provider: "openai_realtime",
        cases: CASE_ID,
        worker: "early_result",
      });
      assert.equal(early.rows[CASE_ID].status, "fail");
      assert.deepEqual(chainOf(early.timeline), [
        CHAIN[0],
        CHAIN[3],
        CHAIN[1],
        CHAIN[2],
      ]);
      assert.deepEqual(early.boot.caller_stop_codes, {
        [CASE_ID]: "operation_not_open",
      });

      // The database is there, but Gemini's connections are not reserved. The
      // report names every case although the worker dies at the end.
      const gemini = await runJob({
        h,
        dir,
        serviceFile,
        provider: "gemini_live",
        cases: `VA-R01,${CASE_ID},VA-R06`,
        worker: "dies",
      });
      assert.deepEqual(
        Object.values(gemini.rows).map(({ case_id, status, reason }) => [
          case_id,
          status,
          reason,
        ]),
        [
          ["VA-R01", "not_run", "provider_protocol_has_no_arguments_delta"],
          ["VA-R03", "not_run", "not_selected"],
          [CASE_ID, "not_run", "fixture_unavailable"],
          ["VA-R06", "not_run", "fixture_unavailable"],
          ["VA-A01", "not_run", "not_selected"],
          ["VA-A02", "not_run", "not_selected"],
          ["VA-A04", "not_run", "not_selected"],
          ["VA-A05", "not_run", "not_selected"],
        ],
      );
      assert.deepEqual(gemini.boot.fixture_gaps, {
        [CASE_ID]: "reserved_provider_sessions_too_few",
      });
      assert.equal(gemini.boot.executed_synthetic_calls, 0);
      assert.equal(gemini.synthesized, 0);
    }),
);
