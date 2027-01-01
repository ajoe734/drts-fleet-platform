// VCS-INTEGRATION-001-DEV-8: VA-R05 runs on an operation that the product
// itself leaves pending, or it does not run.
//
// What is real in the database tests: job-runner.mjs as its own process, its
// ARI loopback, API observer proxy, bridge and evaluator, r05-pending-fixture
// over psql, and apps/api's tool ports, confirmation, repositories and
// migrations on an isolated PostgreSQL database. Every operation, receipt and
// application event is written by that product code.
//
// The worker's side of a call is real as well: apps/voice-media-worker's own
// call route, tool executor and API client decide what is flushed, what counts
// as an answer to a readback, and what evidence goes with it. Its transport
// reports the provider's responses to the job's own observer.
//
// The product connects with an ordinary role, and the fixture with one that has
// only the rights it needs.
//
// What is simulated: the voice provider (WORKER below), speech synthesis, the
// Google metadata server, the HTTP layer of apps/api, and the surroundings of
// the call: its admission, its two resolved stops, and the dispatch of a
// vehicle. No provider is contacted, so nothing here is a hosted observation of
// VA-R05.
//
// Run with a PostGIS server, as its superuser, and psql and openssl on PATH.
// openssl makes a certificate that is good for one day. Every case
// makes a database and two logins of its own there, and removes them when it
// ends, also when it fails. Nothing else on the server is changed:
//   UV_BOOKING_TEST_DATABASE_URL=postgres://user:password@127.0.0.1:port/db \
//     node --test tests/d2/voice-customer-service/r05-pending-fixture.test.mjs
// D2_R05_JOB_RUNNER may name another checkout's job-runner.mjs to compare with.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  EXECUTION_ENVELOPE,
  hashOpaqueId,
  OPENAI_REALTIME_BATCH_PLAN,
  plannedProviderSessionsForCase,
  reserveRunBudget,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  audibleParts,
  createSessionLimit,
  createSoundRecogniser,
  createVaR06SignalRouter,
  r05ReservationGap,
  runVaR05ReactiveCaller,
  sendAbortableAudioFrames,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import {
  checkR05Readiness,
  createR05PendingFixture,
  hostedR05Database,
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
const sounding = () =>
  Uint8Array.from({ length: 160 }, (_, i) => (i % 20 < 10 ? 0x10 : 0x90));
const speech = () => [sounding()];

/**
 * Plays the product's side: after each turn, the events a call would bring.
 * `answers` replaces what follows a turn, `fixture` what the database does,
 * and `output` what can still be heard of the product.
 */
async function call({
  answers = {},
  fixture = {},
  output = {},
  caller = {},
} = {}) {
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
    // Longer than a call takes on a busy machine.
    caseTimeoutMs: 30_000,
    sendFrames: async (_, { turnKey, frameIndex, frameCount, onSent }) => {
      if (frameIndex === 0) log.push(turnKey);
      onSent();
      if (frameIndex === frameCount - 1) {
        setTimeout(() => steps[turnKey]?.(events), 1);
      }
    },
    output: {
      waitForOutput: async () => log.push("listened"),
      isOutputPlaying: () => true,
      isOutputFenced: () => true,
      ...output,
    },
    onBargeIn: () => log.push("interrupted"),
    onBargeInOver: () => log.push("finished"),
    onOutputNotFenced: () => log.push("not fenced"),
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
      "bargeIn",
      "listened",
      "interrupted",
      "finished",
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
      "finished",
    ],
    [
      "the old output was over before the caller spoke",
      { output: { isOutputPlaying: () => false } },
      "nothing_to_interrupt",
      "listened",
    ],
    [
      "the old output was not dropped by the time the caller had finished",
      { output: { isOutputFenced: () => false } },
      "output_not_fenced",
      "not fenced",
    ],
    [
      "the old output came back after it was dropped",
      {
        answers: {
          bargeIn: ({ emit }) => {
            emit("output_fenced");
            emit("output_not_fenced");
          },
        },
      },
      "output_not_fenced",
      "finished",
    ],
    [
      "the reserved time ran out while the caller waited to be able to interrupt",
      { output: { waitForOutput: () => new Promise(() => {}) } },
      "timeout",
      "bargeIn",
    ],
    [
      "the conversation lost the provider",
      {
        answers: { requestChange: ({ emit }) => emit("provider_disconnected") },
      },
      "provider_disconnected",
      "requestChange",
    ],
    [
      "no provider session is left for another answer",
      {
        caller: {
          refuseTurn: (() => {
            let turns = 0;
            return ({ first }) => {
              assert.equal(first, turns === 0);
              return (turns += 1) > 3 ? "provider_sessions_used_up" : null;
            };
          })(),
        },
      },
      "provider_sessions_used_up",
      "requestChange",
    ],
    [
      "the interruption is blank audio",
      {
        caller: {
          turns: {
            ...Object.fromEntries(
              Object.keys(TURNS).map((key) => [key, { frames: speech() }]),
            ),
            bargeIn: { frames: [new Uint8Array(160).fill(0xff)] },
          },
        },
      },
      "caller_not_heard",
      "bargeIn",
    ],
    [
      "the caller's audio was not sent",
      { caller: { sendFrames: async () => false } },
      "caller_audio_not_sent",
      undefined,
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
      "finished",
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
      "the reserved time of the provider's voice is used up",
      {
        answers: { requestChange: ({ emit }) => emit("output_limit_reached") },
      },
      "output_limit_reached",
      "requestChange",
    ],
    [
      "the call was handed to a person",
      { answers: { requestChange: ({ emit }) => emit("handoff_observed") } },
      "handoff_stopped",
      "requestChange",
    ],
  ]) {
    const caller = { ...options.caller };
    if (status === "timeout") caller.caseTimeoutMs = 1_000;
    const result = await call({ ...options, caller });
    assert.equal(result.status, status, name);
    assert.equal(result.log.at(-1), lastEntry, name);
  }
});

test("the caller's turns fit the audio and text envelope of one case", async () => {
  assert.equal(SYNTHETIC_UTTERANCES[CASE_ID].text, TURNS.requestFirst);
  // 4.5 characters a second is slow for the voice in use.
  const synthesize = async ({ text }) => ({
    frames: Array.from(
      { length: Math.ceil((text.length / 4.5) * 50) },
      sounding,
    ),
  });
  const turns = await synthesizeMultiTurnCaller(
    SYNTHETIC_UTTERANCES[CASE_ID],
    "token",
    synthesize,
  );
  assert.deepEqual(Object.keys(turns), Object.keys(TURNS));

  // A recording without a voice is refused before anybody is called.
  await assert.rejects(
    synthesizeMultiTurnCaller(
      SYNTHETIC_UTTERANCES[CASE_ID],
      "token",
      async ({ text }) =>
        text === TURNS.bargeIn
          ? { frames: [new Uint8Array(160).fill(0xff)] }
          : synthesize({ text }),
    ),
    /caller_audio_silent/,
  );
});

test("a caller frame counts as sent only when an open line took it", async () => {
  const line = (ws) => ({
    core: { mediaSockets: new Map([["connection", ws]]) },
  });
  const send = async (ws, options = {}) => {
    let heard = 0;
    const sent = await sendAbortableAudioFrames(
      line(ws),
      "connection",
      [sounding(), sounding()],
      0,
      options.signal,
      () => (heard += 1),
    );
    return [sent, heard];
  };
  const open = () => ({ closed: false, sendBinary() {} });
  assert.deepEqual(await send(open()), [true, 2]);
  assert.deepEqual(await send({ ...open(), closed: true }), [false, 0]);
  assert.deepEqual(await send({ ...open(), socket: { destroyed: true } }), [
    false,
    0,
  ]);
  const breaking = open();
  breaking.sendBinary = () => (breaking.closed = true);
  assert.deepEqual(await send(breaking), [false, 0]);
  assert.deepEqual(await send(open(), { signal: AbortSignal.abort() }), [
    false,
    0,
  ]);
});

test("VA-R05 may start only when every condition of its call is met", async () => {
  let opened = 0;
  let open = 0;
  /** One answer after the other, over all connections. */
  const database = (answers, session = "session") => ({
    openSession() {
      opened += 1;
      open += 1;
      return {
        ask: async () => {
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return answer;
        },
        rollback: async () => (open -= 1),
      };
    },
    async query(_sql, { account, channel }) {
      assert.deepEqual([account, channel], ["account", "channel"]);
      if (session instanceof Error) throw session;
      return session;
    },
  });
  let asked = 0;
  const admitted = { account: "account", channel: "channel" };
  const admitCall = async () => {
    asked += 1;
    return { ...admitted, session: "session" };
  };
  const openai = {
    provider: "openai_realtime",
    reservationGap: null,
    checkReadback: async () => null,
    admitCall,
  };
  assert.equal(hostedR05Database({ serviceFile: "/absent" }), null);
  assert.equal(
    await checkR05Readiness({ ...openai, database: null }),
    "fixture_database_not_mounted",
  );
  // Gemini names no response, so nothing would tell old output from new.
  assert.equal(
    await checkR05Readiness({
      provider: "gemini_live",
      admitCall,
      database: database([]),
    }),
    "provider_responses_not_named",
  );
  assert.equal(
    await checkR05Readiness({
      ...openai,
      reservationGap: "confirmation_readback_not_reserved",
      checkReadback: () => assert.fail("asked for nothing"),
      database: database([]),
    }),
    "confirmation_readback_not_reserved",
  );
  assert.equal(
    await checkR05Readiness({
      ...openai,
      checkReadback: async () => "voice_runtime_not_production_capable",
      database: database([]),
    }),
    "voice_runtime_not_production_capable",
  );
  assert.equal(opened, 0);

  const lost = new Error("fixture_database_lost");
  const able = { writable: true, role: true, deadlock: true };
  for (const [answers, expected, connections] of [
    [[lost], "fixture_database_unavailable", 1],
    [[{}], "fixture_database_read_only", 1],
    [[{ ...able, writable: false }], "fixture_database_read_only", 1],
    [[{ ...able, role: false }], "fixture_database_role_not_allowed", 1],
    [
      [{ ...able, deadlock: false }],
      "fixture_database_deadlock_timeout_changed",
      1,
    ],
    [[able, lost], "fixture_database_statement_refused", 1],
    [[able, true, lost], "fixture_database_connections_too_few", 2],
    [[able, true, 1, lost], "fixture_database_connections_too_few", 3],
  ]) {
    opened = 0;
    assert.equal(
      await checkR05Readiness({ ...openai, database: database(answers) }),
      expected,
    );
    assert.deepEqual([opened, open], [connections, 0], expected);
  }

  // Until here nobody was asked to admit a call.
  assert.equal(asked, 0);
  const ready = () => [able, true, 1, 1];
  assert.equal(
    await checkR05Readiness({ ...openai, database: database(ready()) }),
    null,
  );
  assert.equal(asked, 1);
  for (const [found, admit, expected] of [
    ["session", async () => null, "fixture_call_not_admitted"],
    ["session", async () => Promise.reject(lost), "fixture_call_not_admitted"],
    [null, admitCall, "fixture_database_not_used_by_api"],
    ["another", admitCall, "fixture_database_not_used_by_api"],
    [lost, admitCall, "fixture_database_not_used_by_api"],
    // An admission that names no session proves nothing.
    [null, async () => admitted, "fixture_database_not_used_by_api"],
  ]) {
    assert.equal(
      await checkR05Readiness({
        ...openai,
        database: database(ready(), found),
        admitCall: admit,
      }),
      expected,
    );
  }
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
      flush: (dropped_output) => {
        const flush = {
          kind: "external_media_flush",
          connection_id: "connection",
          dropped_output,
        };
        bridge.onAriObservation(flush);
        router.onAriObservation(flush);
      },
      sound: (follows_output) =>
        bridge.onAriOutboundAudio({
          connectionId: "connection",
          rms: 0.2,
          follows_output,
        }),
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
  assert.equal(
    run((on) => (on.interrupt(), on.flush(false))),
    0,
    "the output was over by itself",
  );
  assert.equal(
    run((on) => (on.interrupt(), on.sound(false), on.flush(true))),
    0,
    "only what was said after that was dropped",
  );
  assert.equal(
    run(
      (on) => (on.sound(false), on.interrupt(), on.sound(true), on.flush(true)),
    ),
    1,
    "the interrupted output went on until it was dropped",
  );
  assert.equal(
    run((on) => (on.interrupt(), on.flush(false), on.flush(true))),
    1,
    "more of it came, and was dropped",
  );
});

test("once the output was dropped, nothing may be heard before the provider answers anew", () => {
  const run = (play, provider = "openai") => {
    const named = provider === "openai";
    const bridge = createLiveObservationBridge({
      now: () => 1,
      startedAtMs: 0,
    });
    const router = createVaR06SignalRouter({ bridge, caseId: CASE_ID });
    const heard = [];
    router.signals.addEventListener("output_not_fenced", () =>
      heard.push("not fenced"),
    );
    // Like the product's own observer, which hashes the name of a response
    // together with its connection.
    const wire = (event_type, response, connection = "conversation") =>
      bridge.onProviderWireObservation({
        provider,
        event_type,
        connection_sha256: hashOpaqueId(connection),
        ...(named && response
          ? {
              provider_turn_sha256: hashOpaqueId(`${connection}:${response}`),
            }
          : {}),
      });
    const audio = (rms, audible_parts, connectionId = "own", ...sounds) => {
      const payload = {
        connectionId,
        bytes: 1600,
        rms,
        audible_parts,
        audible_sha256: sounds,
      };
      bridge.onAriOutboundAudio(payload);
      router.onAriOutboundAudio(payload);
    };
    const present = {
      case_id: CASE_ID,
      kind: "tool_execution",
      tool_name: "present_confirmation",
    };
    const flush = () => {
      const flushed = { kind: "external_media_flush", connection_id: "own" };
      bridge.onAriObservation(flushed);
      router.onAriObservation(flushed);
    };
    bridge.beginCase(CASE_ID);
    bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "own" });
    router.bindMedia({ connectionId: "own", sessionId: "session" });
    wire("provider_connected");
    wire("response_created", "old");
    audio(0.2);
    play({
      wire,
      audio,
      flush,
      says: (...sounds) => audio(0.2, [true], "own", ...sounds),
      readsAloud: (sound) => {
        bridge.onApiRequest(present);
        bridge.onApiObservation({
          ...present,
          status_code: 201,
          outcome: "ok",
        });
        flush();
        audio(0.2, [true], "own", sound);
        bridge.onApiRequest({
          case_id: CASE_ID,
          kind: "confirmation_readback",
        });
      },
      interrupt: () =>
        bridge.onCallerBargeInSent({ caseId: CASE_ID, connectionId: "own" }),
      finish: () => bridge.onCallerBargeInOver({ caseId: CASE_ID }),
    });
    router.dispose();
    const recorded = bridge
      .getState()
      .evaluationEvents.filter((row) => row.event_type === "output_not_fenced");
    assert.equal(recorded.length, heard.length);
    assert.equal(bridge.hasOutputNotFenced(CASE_ID), heard.length > 0);
    return heard.length;
  };
  const dropped = (on) => (on.interrupt(), on.audio(0.2), on.flush());
  const fenced = (on) => (dropped(on), on.finish());
  const answers = (on) => on.wire("response_created", "new");

  for (const [name, broken, play, provider] of [
    ["nothing more is heard", 0, (on) => fenced(on)],
    ["old output", 1, (on) => (fenced(on), on.audio(0.2), on.audio(0.2))],
    [
      "old output that is dropped again",
      1,
      (on) => (fenced(on), on.audio(0.2), on.flush()),
    ],
    [
      "old output, and then the new answer",
      1,
      (on) => (
        fenced(on),
        on.audio(0.2),
        on.flush(),
        on.wire("response_created", "new"),
        on.audio(0.2)
      ),
    ],
    [
      "a short sound in a chunk that is quiet as a whole",
      1,
      (on) => (fenced(on), on.audio(0.002, [false, true])),
    ],
    ["silence", 0, (on) => (fenced(on), on.audio(0.002, [false, false]))],
    ...[
      ["old", 1],
      ["new", 0],
    ].map(([sound, broken]) => [
      `a ${sound} sound that goes on from one quiet chunk to the next`,
      broken,
      (on) => (
        on.audio(0.002, [false], "own", "old"),
        fenced(on),
        answers(on),
        on.audio(0.002, [false], "own", sound)
      ),
    ]),
    [
      "output of another call",
      0,
      (on) => (fenced(on), on.audio(0.2, [true], "other")),
    ],
    [
      "the new answer",
      0,
      (on) => (fenced(on), on.wire("response_created", "new"), on.audio(0.2)),
    ],
    [
      "a response that begins while the caller still speaks",
      1,
      (on) => (dropped(on), answers(on), on.audio(0.2), on.finish()),
    ],
    [
      "the same response, once the caller has finished",
      1,
      (on) => (dropped(on), answers(on), on.finish(), on.audio(0.2)),
    ],
    [
      "the same response, announced again once the caller has finished",
      1,
      (on) => (
        dropped(on),
        answers(on),
        on.finish(),
        answers(on),
        on.audio(0.2)
      ),
    ],
    [
      "a response that asks for a tool while the caller speaks, then the answer",
      0,
      (on) => (
        dropped(on),
        on.wire("response_created", "early"),
        on.wire("arguments_complete", "early"),
        on.finish(),
        answers(on),
        on.audio(0.2)
      ),
    ],
    [
      "a response that begins after the caller has finished, but before the drop",
      1,
      (on) => (
        on.interrupt(),
        on.finish(),
        answers(on),
        on.flush(),
        on.audio(0.2)
      ),
    ],
    [
      "the new answer, in sounds of its own, one of them twice",
      0,
      (on) => (
        on.says("a", "b"),
        fenced(on),
        answers(on),
        on.says("c", "d"),
        on.says("c")
      ),
    ],
    [
      "a sound from before, after the provider began a new answer",
      1,
      (on) => (on.says("a", "b"), fenced(on), answers(on), on.says("c", "b")),
    ],
    [
      "a sound that the caller was interrupting, after the new answer began",
      1,
      (on) => (
        on.interrupt(),
        on.says("a"),
        on.flush(),
        on.finish(),
        answers(on),
        on.says("a")
      ),
    ],
    [
      "a readback that is repeated word for word",
      0,
      (on) => (
        on.readsAloud("summary"),
        on.says("a"),
        fenced(on),
        answers(on),
        on.readsAloud("summary")
      ),
    ],
    [
      "what was said right after a readback, again",
      1,
      (on) => (
        on.readsAloud("summary"),
        on.says("a"),
        fenced(on),
        answers(on),
        on.says("a")
      ),
    ],
    [
      "the new answer, after the old one was announced again",
      0,
      (on) => (
        fenced(on),
        on.wire("response_created", "old"),
        on.wire("response_created", "new"),
        on.audio(0.2)
      ),
    ],
    [
      "the old response, announced again",
      1,
      (on) => (fenced(on), on.wire("response_created", "old"), on.audio(0.2)),
    ],
    [
      "a response that is only known from its end, announced again",
      1,
      (on) => (
        on.wire("response_done", "earlier"),
        fenced(on),
        on.wire("response_created", "earlier"),
        on.audio(0.2)
      ),
    ],
    [
      "a response that is announced without a name",
      1,
      (on) => (fenced(on), on.wire("response_created"), on.audio(0.2)),
    ],
    [
      "a response that began before the output was dropped",
      1,
      (on) => (
        on.interrupt(),
        answers(on),
        on.flush(),
        on.finish(),
        answers(on),
        on.audio(0.2)
      ),
    ],
    [
      "the end of the old response",
      1,
      (on) => (fenced(on), on.wire("response_done", "old"), on.audio(0.2)),
    ],
    [
      "a response on a second connection",
      1,
      (on) => (
        fenced(on),
        on.wire("provider_connected", null, "transcription"),
        on.wire("response_created", "new", "transcription"),
        on.audio(0.2)
      ),
    ],
    [
      "a response on a connection that is lost",
      1,
      (on) => (
        fenced(on),
        on.wire("provider_disconnected"),
        on.wire("response_created", "new"),
        on.audio(0.2)
      ),
    ],
    ...["conversation", "reconnected"].map((connection) => [
      `the old response after a reconnect, on the connection "${connection}"`,
      1,
      (on) => (
        fenced(on),
        on.wire("provider_disconnected"),
        on.wire("provider_connected", null, "reconnected"),
        on.wire("response_created", "old", connection),
        on.audio(0.2)
      ),
    ]),
    [
      "a response on a connection that nobody opened",
      1,
      (on) => (
        fenced(on),
        on.wire("response_created", "new", "unknown"),
        on.audio(0.2)
      ),
    ],
    [
      "a tool call",
      1,
      (on) => (fenced(on), on.wire("arguments_complete", "new"), on.audio(0.2)),
    ],
    [
      "a tool call of a provider that names no response",
      1,
      (on) => (fenced(on), on.wire("arguments_complete"), on.audio(0.2)),
      "gemini_vertex",
    ],
  ]) {
    assert.equal(run(play, provider), broken, name);
  }
});

test("the provider's voice may not exceed what was reserved for it, and a readback is not its voice", () => {
  const bridge = createLiveObservationBridge({ now: () => 1, startedAtMs: 0 });
  const router = createVaR06SignalRouter({
    bridge,
    caseId: CASE_ID,
    maxOutputMs: 1_000,
  });
  let reached = 0;
  router.signals.addEventListener("output_limit_reached", () => (reached += 1));
  bridge.beginCase(CASE_ID);
  bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "own" });
  router.bindMedia({ connectionId: "own", sessionId: "session" });
  const play = (ms, connectionId = "own") => {
    // Silence is paid for as well.
    const payload = { connectionId, bytes: ms * 8, rms: 0 };
    bridge.onAriOutboundAudio(payload);
    router.onAriOutboundAudio(payload);
  };
  const flush = () => {
    const flushed = { kind: "external_media_flush", connection_id: "own" };
    bridge.onAriObservation(flushed);
    router.onAriObservation(flushed);
  };
  const present = {
    case_id: CASE_ID,
    kind: "tool_execution",
    tool_name: "present_confirmation",
  };
  const given = (outcome = "ok") => {
    bridge.onApiRequest(present);
    bridge.onApiObservation({ ...present, status_code: 201, outcome });
  };
  const readAloud = (end) => {
    given();
    flush();
    play(5_000);
    end();
  };
  const isOver = () =>
    bridge.onApiRequest({ case_id: CASE_ID, kind: "confirmation_readback" });

  play(100);
  readAloud(isOver);
  play(100, "other");
  // What is dropped was paid for.
  play(100);
  flush();
  // One that the caller breaks off, and one that never reports its end.
  readAloud(flush);
  play(100);
  readAloud(() =>
    bridge.onApiRequest({ ...present, tool_name: "get_operation_status" }),
  );
  play(100);
  // The provider still speaks until the readback makes room for itself, and
  // when the API refuses to give one out.
  given();
  play(100);
  given("rejected");
  flush();
  play(100);
  play(399);
  assert.equal(reached, 0);
  play(1);
  assert.equal(reached, 1);
  router.dispose();
});

/** A sound that never repeats itself, unlike a tone. */
const noise = (ms, seed = 1) => {
  let state = seed;
  return Uint8Array.from({ length: ms * 8 }, () => {
    state = (state * 48_271) % 2_147_483_647;
    // Loud, of either sign.
    return (state & 0x80) | (state % 0x40);
  });
};
const cut = (sound, bytes) =>
  Array.from({ length: Math.ceil(sound.length / bytes) }, (_, i) =>
    sound.subarray(i * bytes, (i + 1) * bytes),
  );

test("a sound is recognised wherever it starts and however it is cut", () => {
  const LINE = { connectionId: "own", stretch: "first" };
  /** Every digest of what comes in these chunks. */
  const digestsOf = (chunks, recognise = createSoundRecogniser()) =>
    chunks.flatMap((chunk) => recognise(LINE, chunk));
  const quiet = (bytes) => new Uint8Array(bytes).fill(0xff);
  const sound = noise(200);
  const known = new Set(digestsOf([sound]));
  // One from each sample on, as long as 20ms of it are left.
  assert.equal(known.size, sound.length - 159);

  for (const bytes of [1, 7, 80, 160, 161, 1_600]) {
    assert.deepEqual(digestsOf(cut(sound, bytes)), [...known], `${bytes}`);
  }
  assert.deepEqual(digestsOf([sound.subarray(0, 40), sound.subarray(40)]), [
    ...known,
  ]);
  for (const lead of [1, 40, 80, 159, 160]) {
    const late = Buffer.concat([quiet(lead), sound, quiet(160)]);
    const digests = new Set(digestsOf(cut(late, 160)));
    for (const digest of known) assert.ok(digests.has(digest), `${lead}`);
  }
  // No more than 20ms of it, out of the middle.
  const [short, ...more] = digestsOf([sound.subarray(333, 493)]);
  assert.ok(known.has(short));
  assert.deepEqual(more, []);

  // Not another sound, nothing that is shorter, and nothing that is silent.
  const others = digestsOf(cut(noise(200, 2), 80));
  assert.equal(others.length, known.size);
  assert.ok(!others.some((digest) => known.has(digest)));
  assert.deepEqual(digestsOf([sound.subarray(0, 159)]), []);
  assert.deepEqual(digestsOf([quiet(400), quiet(400)]), []);

  // What another connection plays, or what follows once the output was
  // dropped, does not continue it.
  for (const change of [{ connectionId: "other" }, { stretch: "second" }]) {
    const recognise = createSoundRecogniser();
    assert.deepEqual(recognise(LINE, sound.subarray(0, 159)), []);
    assert.deepEqual(
      recognise({ ...LINE, ...change }, sound.subarray(159, 318)),
      [],
    );
  }
  // Meanwhile the other one's sound does not get in between either.
  const recognise = createSoundRecogniser();
  assert.deepEqual(
    cut(sound, 80).flatMap((chunk) => {
      recognise({ ...LINE, connectionId: "other" }, noise(20, 3));
      return recognise(LINE, chunk);
    }),
    [...known],
  );
});

test("what is played next continues the sound, unless output was dropped or a readback begins or ends", () => {
  const bridge = createLiveObservationBridge({ now: () => 1, startedAtMs: 0 });
  bridge.beginCase(CASE_ID);
  bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "own" });
  const present = {
    case_id: CASE_ID,
    kind: "tool_execution",
    tool_name: "present_confirmation",
  };
  const flush = (connection_id = "own") =>
    bridge.onAriObservation({ kind: "external_media_flush", connection_id });
  const seen = new Set();
  let current;
  for (const [happens, isNew] of [
    [() => {}, true],
    [() => flush("other"), false],
    [() => flush(), true],
    [() => flush(), true],
    [() => bridge.onApiRequest(present), false],
    [
      () =>
        bridge.onApiObservation({
          ...present,
          status_code: 201,
          outcome: "ok",
        }),
      false,
    ],
    // The readback begins, and is over.
    [() => flush(), true],
    [
      () =>
        bridge.onApiRequest({
          case_id: CASE_ID,
          kind: "confirmation_readback",
        }),
      true,
    ],
  ]) {
    happens();
    const stretch = bridge.outputStretch(CASE_ID);
    if (!isNew) assert.equal(stretch, current);
    else assert.ok(!seen.has(stretch), stretch);
    seen.add((current = stretch));
  }
});

test("a call may take the provider sessions that are reserved for it, and no more", () => {
  const bridge = createLiveObservationBridge({
    expectedWireProvider: "openai",
  });
  const wire = (event_type, name) =>
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: hashOpaqueId(name),
      event_type,
    });
  const opens = (name) => wire("provider_connected", name);
  const loses = (name) => wire("provider_disconnected", name);
  const begin = (caseId, reserved) => {
    bridge.beginCase(caseId);
    const limit = createSessionLimit({
      reserved,
      count: () => bridge.providerConnections(caseId),
    });
    return (reached, refusal, first = false) =>
      assert.deepEqual(
        [limit.isReached(), limit.refuseTurn({ first })],
        [reached, refusal],
      );
  };
  const none = "provider_sessions_not_observed";
  const usedUp = "provider_sessions_used_up";

  // The conversation, one answer and a reconnect.
  let expect = begin(CASE_ID, 3);
  expect(false, null, true);
  expect(false, none);
  opens("a");
  opens("a");
  expect(false, null);
  opens("answer");
  loses("answer");
  expect(false, null);
  loses("a");
  expect(false, null);
  opens("b");
  expect(false, usedUp);
  // The worker would connect once more.
  loses("b");
  expect(true, usedUp);

  // A connection of the call before does not count, however late it goes.
  expect = begin("VA-A02", 1);
  loses("b");
  expect(false, none);
  opens("c");
  expect(false, usedUp);
  loses("c");
  expect(true, usedUp);

  // More than were reserved, all at once.
  expect = begin("VA-R03", 1);
  opens("d");
  opens("e");
  expect(true, usedUp);

  // After a handoff or a hangup the worker does not come back.
  for (const [caseId, ends] of [
    [
      "VA-A04",
      () =>
        bridge.onApiObservation({
          case_id: "VA-A04",
          kind: "handoff",
          status_code: 201,
        }),
    ],
    ["VA-A05", () => bridge.onAriObservation({ kind: "carrier_stasis_end" })],
  ]) {
    expect = begin(caseId, 1);
    opens(caseId);
    ends();
    loses(caseId);
    expect(false, usedUp);
  }
});

test("what a call took is counted once the worker has closed all of it", async () => {
  for (const caseId of ["VA-A02", CASE_ID, "VA-R06"]) {
    const bridge = createLiveObservationBridge({
      expectedWireProvider: "openai",
    });
    const wire = (event_type, name) =>
      bridge.onProviderWireObservation({
        provider: "openai",
        connection_sha256: hashOpaqueId(caseId + name),
        event_type,
      });
    const opens = (name) => wire("provider_connected", name);
    const closes = (name) => wire("provider_disconnected", name);
    const hangUp = () =>
      bridge.onAriObservation({ kind: "carrier_stasis_end" });
    const later = () => new Promise((resolve) => setTimeout(resolve, 50));
    const settle = async (limits) => {
      const { opened, open } = await createSessionLimit({
        reserved: 1,
        count: () => bridge.providerConnections(caseId),
      }).settle(limits);
      return [opened, open];
    };
    bridge.beginCase(caseId);
    assert.deepEqual(await settle(), [0, false]);
    opens("conversation");
    opens("answer");
    closes("answer");
    hangUp();
    let settled = settle();
    // Under way when the call ended.
    opens("late");
    closes("conversation");
    await later();
    closes("late");
    assert.deepEqual(await settled, [3, false]);
    // One that the worker never closes.
    opens("forgotten");
    assert.deepEqual(await settle({ timeoutMs: 60 }), [4, true]);

    // The call ends just before the worker connects again.
    bridge.beginCase("VA-A04");
    const count = () => bridge.providerConnections("VA-A04");
    const limit = createSessionLimit({ reserved: 1, count });
    opens("lost");
    closes("lost");
    assert.equal(limit.isReached(), true);
    hangUp();
    settled = limit.settle();
    await later();
    opens("again");
    await later();
    closes("again");
    const { opened, open } = await settled;
    assert.deepEqual([opened, open], [2, false]);
  }
});

test("a run with VA-R05 is reserved for all that its call may take", () => {
  const answers = Object.keys(TURNS).filter((turn) =>
    turn.startsWith("confirm"),
  );
  const planned = plannedProviderSessionsForCase(CASE_ID, "openai_realtime");
  assert.equal(planned, 1 + answers.length + 1);
  const env = {
    VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
    VOICE_CONFIRMATION_TTS_URL: "http://127.0.0.1:8081/speech",
  };
  assert.equal(r05ReservationGap(env, planned), null);
  for (let fewer = 0; fewer < planned; fewer += 1) {
    assert.equal(
      r05ReservationGap(env, fewer),
      "provider_sessions_not_reserved",
    );
  }

  // Every case has a run that it fits in, and all of them take more than one.
  const sessions = (cases) =>
    cases.reduce(
      (sum, id) => sum + plannedProviderSessionsForCase(id, "openai_realtime"),
      0,
    );
  const limit = EXECUTION_ENVELOPE.maxTotalProviderSessions;
  assert.deepEqual(
    OPENAI_REALTIME_BATCH_PLAN.flat().sort(),
    [...D2_CASE_IDS].sort(),
  );
  for (const batch of OPENAI_REALTIME_BATCH_PLAN) {
    assert.ok(sessions(batch) <= limit, batch.join());
  }
  assert.ok(sessions(D2_CASE_IDS) > limit);
});

test("R05 shares boot with A01 but the next paid case must fit both caps", () => {
  const quote = (cases, max_budget_usd) =>
    reserveRunBudget({
      cases,
      provider: "openai_realtime",
      dry_run: false,
      includes_tts: true,
      max_budget_usd,
    });
  const solo = quote([CASE_ID]);
  assert.equal(solo.ok, true);
  assert.equal(solo.planned_provider_sessions, 7);
  assert.deepEqual(quote([CASE_ID, "VA-A01"]), solo);
  const pair = [CASE_ID, "VA-R03"];
  const full = quote(pair);
  assert.equal(full.ok, true);
  assert.equal(full.planned_provider_sessions, 8);
  assert.equal(full.max_budget_usd, 5);
  assert.ok(
    full.breakdown_usd.provider_sessions_usd >
      solo.breakdown_usd.provider_sessions_usd,
  );
  assert.ok(
    full.breakdown_usd.tts_synthesis_usd > solo.breakdown_usd.tts_synthesis_usd,
  );
  assert.equal(quote(pair, full.reserved_usd).ok, true);
  const short = quote(pair, full.reserved_usd - 0.000001);
  assert.deepEqual(
    [short.ok, short.reason, short.detail_code],
    [false, "budget_exhausted", "worst_case_exceeds_cap"],
  );
  assert.equal(
    quote([...pair, "VA-A04"]).detail_code,
    "session_count_exceeds_envelope",
  );
});

test("a confirmation may be read aloud only at a cost that is reserved", () => {
  const url = "http://127.0.0.1:8081/speech";
  const confirmationReadbackGap = (env) =>
    r05ReservationGap(
      env,
      plannedProviderSessionsForCase(CASE_ID, "openai_realtime"),
    );
  const env = {
    VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
    VOICE_CONFIRMATION_TTS_URL: url,
  };
  assert.equal(confirmationReadbackGap(env), null);
  assert.equal(
    confirmationReadbackGap({
      VOICE_CONFIRMATION_READBACK_MODE: " TTS_ONLY ",
      VOICE_CONFIRMATION_TTS_URL: ` ${url} `,
    }),
    null,
  );
  for (const change of [
    ...["native_duplex", "auto", "", undefined, "disabled", "other"].map(
      (mode) => ({ VOICE_CONFIRMATION_READBACK_MODE: mode }),
    ),
    ...[
      undefined,
      "",
      "speech",
      "https://api.openai.com/v1/audio/speech",
      "https://texttospeech.googleapis.com/v1/text:synthesize",
      "http://127.0.0.1.example.com/speech",
      "http://127.0.0.1@example.com/speech",
      "http://10.0.0.1/speech",
    ].map((address) => ({ VOICE_CONFIRMATION_TTS_URL: address })),
  ]) {
    assert.equal(
      confirmationReadbackGap({ ...env, ...change }),
      "confirmation_readback_not_reserved",
      JSON.stringify(change),
    );
  }
});

test("the job's PBX tells what it plays, and what still waits behind it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const [ariUsername, ariPassword] = ["user", "password"];
  const core = new AriLoopbackProtocolCore({ ariUsername, ariPassword });
  const [connectionId, another] = [1, 2].map(() => {
    const { body } = core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/channels/externalMedia",
      authHeader: `Basic ${btoa(`${ariUsername}:${ariPassword}`)}`,
    });
    return body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  });
  const send = (frame) => core.handleWorkerMediaFrame(connectionId, frame);
  const [first, second, third] = [320, 160, 80].map((bytes) =>
    new Uint8Array(bytes).fill(0x10),
  );
  const nothing = { playing: null, queued: [] };
  const plays = (at, playing, queued) => {
    t.mock.timers.tick(at - Date.now());
    const now = core.getPlayback(connectionId);
    assert.deepEqual(
      [now.playing?.startedAtMs, now.playing?.frame, now.queued],
      [playing?.[0], playing?.[1], queued],
      `at ${at}`,
    );
  };
  assert.deepEqual(core.getPlayback("nobody's"), nothing);
  send(first);
  send(second);
  send("START_MEDIA_BUFFERING");
  send("STOP_MEDIA_BUFFERING 00000000-0000-4000-8000-000000000001");
  send(third);
  plays(0, null, [first, second, third]);
  plays(20, [20, first], [second, third]);
  plays(59, [20, first], [second, third]);
  plays(60, [60, second], [third]);
  plays(80, [80, third], []);
  plays(90, null, []);
  // Each line has its own output, and only its own flush drops that.
  core.handleWorkerMediaFrame(another, third);
  t.mock.timers.tick(20);
  assert.equal(core.getPlayback(another).playing.frame, third);
  assert.deepEqual(core.getPlayback(connectionId), nothing);
  send("FLUSH_MEDIA");
  assert.equal(core.getPlayback(another).playing.frame, third);
  // Dropped, by a flush or with the line, whether it was being played or not.
  for (const drop of [
    () => send("FLUSH_MEDIA"),
    () => core.closeMediaConnection(connectionId),
  ]) {
    send(first);
    send(second);
    t.mock.timers.tick(20);
    assert.equal(core.getPlayback(connectionId).playing.frame, first);
    drop();
    assert.deepEqual(core.getPlayback(connectionId), nothing);
    t.mock.timers.tick(100);
    assert.deepEqual(core.getPlayback(connectionId), nothing);
  }
});

test("output is heard only while it is played, not while it is queued or pauses", async () => {
  let clock = 0;
  let output = { playing: null, queued: [] };
  const router = createVaR06SignalRouter({
    caseId: CASE_ID,
    now: () => clock,
    promptQuietMs: 40,
    playback: () => output,
  });
  const quiet = new Uint8Array(160).fill(0xff);
  const queue = (...frames) => {
    const { playing, queued } = output;
    output = { playing, queued: [...queued, Buffer.concat(frames)] };
  };
  const dequeue = () => {
    const [frame, ...queued] = output.queued;
    output = { playing: { frame, startedAtMs: clock }, queued };
  };
  /** When it is heard, in steps of 10ms from now on. */
  const heardFor = (ms) => {
    const times = [];
    for (const start = clock; clock < start + ms; clock += 10) {
      if (router.isOutputPlaying()) times.push(clock - start);
    }
    return times;
  };
  assert.deepEqual([heardFor(20), router.hasOutputLeft()], [[], false]);

  // It arrived long ago. That does not mean that anybody has heard it.
  queue(quiet, quiet, sounding(), quiet, sounding());
  queue(sounding(), sounding().subarray(80));
  assert.deepEqual([heardFor(500), router.hasOutputLeft()], [[], true]);
  dequeue();
  assert.deepEqual(heardFor(100), [40, 50, 80, 90]);
  // Its time is over, and the next one is late.
  assert.deepEqual([heardFor(60), router.hasOutputLeft()], [[], true]);
  dequeue();
  assert.deepEqual(heardFor(100), [0, 10, 20]);
  assert.equal(router.hasOutputLeft(), false);

  // Of a chunk that ends in silence, nothing is left once the voice is over.
  queue(sounding(), quiet, quiet);
  dequeue();
  assert.equal(router.hasOutputLeft(), true);
  assert.deepEqual([heardFor(20), router.hasOutputLeft()], [[0, 10], false]);
  queue(quiet, quiet);
  assert.equal(router.hasOutputLeft(), false);
  assert.deepEqual(
    audibleParts(new Uint8Array(200).fill(0x10).fill(0xff, 160)),
    [true, false],
  );
  // The clock was set back in between.
  output.queued = [Buffer.concat([sounding(), quiet])];
  dequeue();
  clock -= 10;
  assert.equal(router.isOutputPlaying(), true);

  // The caller listens for as long as something is queued, and a little more.
  const wait = async (step) => {
    clock = 0;
    const ticking = setInterval(() => step((clock += 2)), 1);
    await router.waitForOutput();
    clearInterval(ticking);
    return clock;
  };
  output = { playing: null, queued: [sounding()] };
  let dequeuedAt;
  const heardAt = await wait((at) => {
    if (at < 220 || dequeuedAt) return;
    dequeuedAt = at;
    dequeue();
  });
  assert.ok(router.isOutputPlaying() && heardAt >= dequeuedAt, `${heardAt}`);
  // The whole job stood still in between. The output is queued all the same.
  output = { playing: null, queued: [sounding()] };
  let stoodStill = false;
  await wait((at) => {
    if (!stoodStill) clock += 1_000;
    else if (at > 1_100 && output.queued.length > 0) dequeue();
    stoodStill = true;
  });
  assert.equal(router.isOutputPlaying(), true);
  output = { playing: null, queued: [quiet] };
  const gaveUpAt = await wait(() => {});
  assert.ok(!router.isOutputPlaying() && gaveUpAt >= 40, `${gaveUpAt}`);
  router.dispose();
});

test("only this call's own media can prompt, be interrupted or be fenced", () => {
  let clock = 0;
  const now = () => clock;
  const bridge = createLiveObservationBridge({ now, startedAtMs: 0 });
  const played = {};
  const router = createVaR06SignalRouter({
    bridge,
    caseId: CASE_ID,
    now,
    playback: (id) => played[id] ?? { playing: null, queued: [] },
  });
  const heard = [];
  for (const type of [
    "output_fenced",
    "provider_audible_frame",
    "tool_observation",
    "readback_completed",
  ]) {
    router.signals.addEventListener(type, () => heard.push(type));
  }
  bridge.beginCase(CASE_ID);
  const audio = (connectionId) => {
    bridge.onAriOutboundAudio?.({ connectionId, bytes: 160, rms: 0.2 });
    router.onAriOutboundAudio({ connectionId, bytes: 160, rms: 0.2 });
    const playing = { frame: sounding(), startedAtMs: clock };
    played[connectionId] = { playing, queued: [] };
  };
  const flush = (connection_id) => {
    delete played[connection_id];
    const event = { kind: "external_media_flush", connection_id };
    bridge.onAriObservation(event);
    router.onAriObservation(event);
  };
  const answer = (session, tool_name = "respond_to_confirmation") => {
    const row = {
      case_id: CASE_ID,
      kind: "tool_execution",
      tool_name,
      session_sha256: hashOpaqueId(session),
    };
    bridge.onApiRequest(row);
    router.onApiRequest(row);
    const observed = { ...row, status_code: 201, outcome: "ok" };
    bridge.onApiObservation(observed);
    router.onApiObservation(observed);
  };
  const interrupt = () =>
    bridge.onCallerBargeInSent({ caseId: CASE_ID, connectionId: "own" });

  // Before the call has its media, whatever is heard belongs to another call.
  router.bindMedia(null);
  audio("other");
  clock += 10;
  assert.equal(router.isOutputPlaying(), false);

  router.bindMedia({ connectionId: "own", sessionId: "own-session" });
  bridge.onAriObservation({
    kind: "ari_external_media_created",
    connection_id: "own",
    session_id: "own-session",
  });
  bridge.onMediaConnected({ caseId: CASE_ID, connectionId: "own" });
  audio("other");
  answer("other-session");
  clock += 10;
  assert.deepEqual(heard, []);
  assert.equal(router.isOutputPlaying(), false);

  audio("own");
  clock += 10;
  assert.deepEqual(heard, ["provider_audible_frame"]);
  assert.equal(router.isOutputPlaying(), true);
  interrupt();
  flush("other");
  assert.equal(router.isOutputPlaying(), true);
  assert.equal(router.isOutputFenced(), false);

  // A readback of another call does not explain this call's flush away.
  answer("other-session", "present_confirmation");
  flush("own");
  assert.equal(router.isOutputPlaying(), false);
  assert.equal(router.isOutputFenced(), true);
  assert.deepEqual(heard, ["provider_audible_frame", "output_fenced"]);
  answer("own-session");
  assert.equal(heard.at(-1), "tool_observation");
  router.dispose();
});

// --- The product, on an isolated database -------------------------------

/** Another database of the server, or another login. */
const serverUrl = ({
  database = new URL(databaseUrl).pathname.slice(1),
  ...login
} = {}) =>
  Object.assign(new URL(databaseUrl), { pathname: `/${database}`, ...login })
    .href;
const connect = (options) => {
  const { Pool } = createRequire(new URL("apps/api/package.json", root))("pg");
  const pool = new Pool({ connectionString: serverUrl(options) });
  // A connection that the server ends while it is idle is no error here.
  pool.on("error", () => {});
  return pool;
};

/** Whoever uses the pool from now on connects as that. */
async function reconnectAs(pool, options) {
  pool.options.connectionString = serverUrl(options);
  await reconnect(pool);
}
/** A pool goes by its options only when it opens a connection. */
async function reconnect(pool) {
  while (pool.idleCount > 0) (await pool.connect()).release(true);
}

const bundles = new Map();
/** The repository's own TypeScript, as one CommonJS module. */
function bundle(tsconfig, contents) {
  if (!bundles.has(contents)) {
    const require = createRequire(import.meta.url);
    const { buildSync } = createRequire(require.resolve("vitest/package.json"))(
      "esbuild",
    );
    const { outputFiles } = buildSync({
      absWorkingDir: fileURLToPath(root),
      stdin: { contents, resolveDir: fileURLToPath(root), loader: "ts" },
      alias: {
        "@drts/contracts": "./packages/contracts/src/index.ts",
        "@drts/control-plane-auth":
          "./packages/control-plane-auth/src/index.ts",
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
      tsconfig,
      bundle: true,
      platform: "node",
      format: "cjs",
      logLevel: "error",
      write: false,
    });
    bundles.set(contents, outputFiles[0].text);
  }
  return bundles.get(contents);
}

let productModules;
/** apps/api's own code and the repository's fixtures for it, as in Vitest. */
function loadProduct() {
  if (productModules) return productModules;
  const module = { exports: {} };
  const code = bundle(
    "apps/api/tsconfig.json",
    `
      export { createJourneyHarness } from "./tests/integration/voice-customer-service/w7-journey-geo/postgres-harness.ts";
      export { createRebookLeg } from "./tests/integration/voice-customer-service/w7-rebook/caller-leg.ts";
      export { makeSpeechMuLawFrame, readbackPcm } from "./tests/unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture.ts";
      export { VoiceBookingAuthorizationService } from "./apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts";
      export { voiceToolExecutionRequestSchema } from "@drts/contracts";
    `,
  );
  runInThisContext(`(function(require, module, exports) {
    ${code}
  })`)(
    createRequire(new URL("apps/api/package.json", root)),
    module,
    module.exports,
  );
  return (productModules = module.exports);
}

/** apps/voice-media-worker's side of a call, for the worker's process. */
const workerModules = () =>
  bundle(
    "apps/voice-media-worker/tsconfig.json",
    `
      export { composeNativeVoiceDuplexSessionFactory } from "./apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts";
      export { MediaWorkerServer } from "./apps/voice-media-worker/src/server/media-worker-server.ts";
      export { attachNativeVoiceCallBridge } from "./apps/voice-media-worker/src/server/native-voice-route.ts";
      export { createConfirmationTtsWavRenderer, createNativeConfirmationReadbackPlayer, createNativeToolCallExecutor, createPbxConfirmationReadbackAudioPlayer } from "./apps/voice-media-worker/src/server/native-confirmation-wiring.ts";
      export { composeConfirmationTtsProvider } from "./apps/voice-media-worker/src/server/provider-composition.ts";
      export { VoiceApiClient } from "./apps/voice-media-worker/src/server/voice-api-client.ts";
      export { pcm16ToMuLaw } from "./apps/voice-media-worker/src/media/audio-codec.ts";
      export { readbackPcm } from "./tests/unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture.ts";
    `,
  );

/** Where job-runner's provider-wire-observer.mjs looks for it. */
const hostedTransport = () =>
  bundle(
    "apps/voice-media-worker/tsconfig.json",
    `export * from "./apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts";`,
  );

/**
 * What a model has to make of the caller's requests, by their exact words.
 * Nothing here may be asked for that the words do not say, so a changed
 * request has to be understood anew.
 */
function requestIn(words) {
  const tomorrow = new Date(Date.now() + 32 * 3_600_000)
    .toISOString()
    .slice(0, 10);
  const request = {
    "現在叫車，台北車站東三門到松山機場一位。": {
      timing: { mode: "on_demand" },
      passenger_count: 1,
      product_preference: "ordinary_taxi",
    },
    "改成明天早上九點預約計程車，三件行李。": {
      timing: {
        mode: "scheduled",
        pickup_at: new Date(`${tomorrow}T09:00:00+08:00`).toISOString(),
        time_zone: "Asia/Taipei",
      },
      luggage_count: 3,
      product_preference: "taxi_reservation",
    },
  }[words];
  assert.ok(request, `Nobody asked for a trip with: ${words}`);
  return request;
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
  const { VoiceBookingAuthorizationService } = loadProduct();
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
  return {
    sid,
    taskRef,
    stops,
    async session() {
      const { claims } = h.makeCtx(session, "");
      const current = await h.repository.findSessionById(sid);
      return {
        ...current,
        resourceScopeId: claims.resourceScopeId,
        routeProfileVersion: claims.routeProfileVersion,
        leaseEpoch: claims.leaseEpoch,
      };
    },
    // Whatever the worker states about the caller goes on as it came.
    async execute(toolCall, trustedContext) {
      assert.equal(trustedContext.voiceSessionId, sid);
      return h.ports.executeToolCall(toolCall, {
        ...h.makeCtx(session, trustedContext.executionRef),
        trustedContext,
        authorizedOrderIds: await authorization.listAuthorizedOrderIds(
          sid,
          scopeId,
        ),
      });
    },
    readbackCompleted: (confirmationId, meta) =>
      h.confirmation.markProposalReadbackCompleted({
        voiceSessionId: sid,
        confirmationId,
        ...meta,
      }),
  };
}

/**
 * The same call without a worker process. The caller still answers on the
 * worker's own call route, which turns a finished readback and their synthetic
 * audio into evidence. Each answer is good for one confirmation.
 */
async function openAnsweredCall(h, channelId) {
  const call = await openCall(h, channelId);
  const context = async (heard) => {
    const session = await call.session();
    return {
      voiceSessionId: call.sid,
      resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion,
      leaseEpoch: session.leaseEpoch,
      sessionVersion: session.sessionVersion,
      inputEpoch: session.inputEpoch,
      lastProcessedInputSequence: 1,
      controlOwner: "ai",
      executionRef: randomUUID(),
      providerConnectionGeneration: 1,
      providerResponseId: randomUUID(),
      providerCallId: randomUUID(),
      sourceUtteranceRefs: [],
      ...heard,
    };
  };
  const leg = loadProduct().createRebookLeg(
    call.sid,
    context,
    call.readbackCompleted,
  );
  const answers = new Map();
  let earlier;
  return {
    ...call,
    close: () => leg.close(),
    tool: async (name, args) => call.execute({ name, args }, await context()),
    /** Reads the proposal to the caller, who agrees to it. */
    async ask(proposal_ref) {
      const shown = await call.execute(
        { name: "present_confirmation", args: { proposal_ref } },
        await context(earlier),
      );
      assert.equal(shown.outcome, "ok", JSON.stringify(shown));
      answers.set(proposal_ref, await leg.listen(shown));
    },
    async confirm(proposal_ref) {
      const answer = answers.get(proposal_ref);
      answers.delete(proposal_ref);
      if (answer) {
        earlier = { sourceUtteranceRefs: answer.sourceUtteranceRefs };
      }
      const stated = await context(answer);
      const command = [
        {
          name: "respond_to_confirmation",
          args: { proposal_ref, decision: "confirm" },
        },
        stated,
      ];
      const result = await call.execute(...command);
      return {
        ...result,
        answer,
        /** The very same request once more, as after a lost response. */
        repeat: () => call.execute(...command),
      };
    },
  };
}

/**
 * A login for one case, that is good for an hour and has the given rights in
 * that case's database.
 */
async function createLogin(admin, username, rights) {
  const password = randomUUID();
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await admin.query(
    `CREATE ROLE ${username} LOGIN PASSWORD '${password}' VALID UNTIL '${until}';
     ${rights.map((right) => `GRANT ${right} TO ${username}`).join(";")}`,
  );
  return { username, password };
}
/** The product reads and writes every table, and owns none. */
const productRights = (schemas) => [
  `USAGE ON SCHEMA ${schemas}`,
  `SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schemas}`,
  `USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schemas}`,
];

/**
 * A migrated database, and the service file an operator would mount. `admin`
 * is a superuser's connection to it, for what only one can arrange.
 *
 * The database and both logins, the product's and the fixture's, are this
 * case's own, and go when it ends. `idFor` gets the database's name, and what it
 * returns becomes part of the logins' names. Where somebody has such a login
 * already, the case fails, and theirs stays.
 */
async function withProduct(
  run,
  { idFor = () => randomUUID().slice(0, 8) } = {},
) {
  const { createJourneyHarness } = loadProduct();
  const h = createJourneyHarness();
  const dir = mkdtempSync(join(tmpdir(), "voice-d2-r05-"));
  const server = connect();
  const logins = [];
  let name;
  let admin;
  // One that cannot be given its rights is not created either.
  const login = async (username, rights) => {
    const created = await createLogin(admin, username, rights);
    logins.push(username);
    return created;
  };
  try {
    await h.open();
    const pool = h.read();
    pool.on("error", () => {});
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
    const { rows } = await pool.query(
      `SELECT current_database() AS name, string_agg(nspname, ', ') AS schemas
       FROM pg_namespace
       WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'`,
    );
    ({ name } = rows[0]);
    admin = connect({ database: name });
    const id = await idFor(name);
    const apiRole = `r05_api_${id}`;
    const role = `r05_${id}`;
    const product = productRights(rows[0].schemas);
    // The API sets no time limits on its connections (database.service.ts).
    // The harness does, and would fail a waiting answer without the fixture.
    pool.options.options = undefined;
    await reconnectAs(pool, {
      database: name,
      ...(await login(apiRole, product)),
    });
    const { password } = await login(role, FIXTURE_RIGHTS);
    const url = new URL(databaseUrl);
    const serviceFile = join(dir, "pg_service.conf");
    const writeService = (user, password) =>
      writeFileSync(
        serviceFile,
        `[${R05_PG_SERVICE}]\nhost=${url.hostname}\nport=${url.port}\ndbname=${name}\nuser=${user}\npassword=${password}\n`,
        { mode: 0o600 },
      );
    writeService(role, password);
    await run({
      h,
      dir,
      serviceFile,
      writeService,
      admin,
      role,
      apiRole,
      name,
    });
  } finally {
    // The database first: with it go the rights that the logins had, and
    // whoever a failed case left connected.
    if (name) {
      await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    if (logins.length) await server.query(`DROP ROLE ${logins}`);
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([admin?.end(), server.end(), h.close()]);
  }
}

/** Every role and database on the server, by name. */
const onServer = async (server) =>
  Object.fromEntries(
    (
      await server.query(
        `SELECT rolname AS name, to_jsonb(r) AS is FROM pg_roles r
         UNION ALL
         SELECT datname, to_jsonb(d) - '{datfrozenxid,datminmxid}'::text[]
         FROM pg_database d`,
      )
    ).rows.map(({ name, is }) => [name, is]),
  );

/** Everything up to the caller's answer to the readback of the replacement. */
async function reachReplacement(h, channelId) {
  const call = await openAnsweredCall(h, channelId);
  const tool = async (name, args) => {
    const result = await call.tool(name, args);
    assert.equal(result.outcome, "ok", JSON.stringify(result));
    return result.data;
  };
  const original = await tool("prepare_booking", {
    task_ref: call.taskRef,
    ...call.stops,
    ...requestIn(TURNS.requestFirst),
  });
  await call.ask(original.proposal_ref);
  const { data: booked } = await call.confirm(original.proposal_ref);
  await assignTaxi(h, booked.booking_ref);
  const { booking_ref } = booked;
  const { replacement_task_ref: task_ref } = await tool("get_booking", {
    booking_ref,
  });
  const { product_preference, ...changes } = requestIn(TURNS.requestChange);
  await tool("prepare_booking_change", { booking_ref, task_ref, changes });
  const replacement = await tool("prepare_booking", {
    task_ref,
    ...call.stops,
    ...changes,
    passenger_count: 1,
    product_preference,
  });
  const cancellation = await tool("prepare_booking_cancellation", {
    booking_ref,
    task_ref,
  });
  await call.ask(cancellation.proposal_ref);
  assert.equal((await call.confirm(cancellation.proposal_ref)).outcome, "ok");
  await call.ask(replacement.proposal_ref);
  const status = () =>
    tool("get_operation_status", { operation_ref: replacement.operation_ref });
  return {
    ...call,
    replacement,
    proposal: hashOpaqueId(replacement.proposal_ref),
    status,
    askAgain: () => call.ask(replacement.proposal_ref),
    confirmReplacement: () => call.confirm(replacement.proposal_ref),
    pickup: async () =>
      (
        await h.read().query(
          `SELECT location_task_ref, expires_at::text, expires_at < now() AS expired
           FROM voice.location_task WHERE voice_session_id = $1 AND field = 'pickup'`,
          [call.sid],
        )
      ).rows[0],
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

/** Readiness for a call that is already open. The API has admitted it. */
const readinessOf = (database, { sid }, channel = "channel") =>
  checkR05Readiness({
    database,
    provider: "openai_realtime",
    reservationGap: null,
    checkReadback: async () => null,
    admitCall: async () => ({
      account: ACCOUNT,
      channel,
      session: sid,
    }),
  });

const FIXTURE_READS = [
  "voice.session",
  "voice.proposal",
  "voice.confirmation",
  "voice.intent",
  "voice.location_task",
  "voice.command_receipt",
  "voice.application_event",
  "ops.phase1_owned_orders",
];
const FIXTURE_WRITES = ["voice.intent", "voice.location_task"];

/** What the fixture needs, and nothing else. */
const FIXTURE_RIGHTS = [
  "USAGE ON SCHEMA voice, ops",
  `SELECT ON ${FIXTURE_READS.join()}`,
  `UPDATE ON ${FIXTURE_WRITES.join()}`,
];

/** As api-observer-proxy.mjs reports the caller's answer to the replacement. */
const answerTo = (call) => ({
  tool_name: "respond_to_confirmation",
  confirmation_decision: "confirm",
  session_sha256: hashOpaqueId(call.sid),
  proposal_ref_sha256: call.proposal,
});
/** The answer itself, reported to the fixture as job-runner.mjs does. */
async function confirmWhile(fixture, call) {
  fixture.onApiRequest(answerTo(call));
  const result = await call.confirmReplacement();
  fixture.onApiObservation(answerTo(call));
  return result;
}

/** Connections of the fixture that hold a lock on a replacement right now. */
const locksHeld = async (h) =>
  (
    await h.read().query(
      `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
       WHERE relation = 'voice.intent'::regclass AND mode = 'RowShareLock'
         AND database = (SELECT oid FROM pg_database
                         WHERE datname = current_database())`,
    )
  ).rows[0].n;

// --- The formal entry ----------------------------------------------------

// Doubles what lies outside the job: the metadata server and speech synthesis.
// Only loopback is left of the network.
const PRELOAD = `
import { appendFileSync, readFileSync } from "node:fs";
const { speech } = JSON.parse(readFileSync(process.env.R05_TEST_SCRIPT, "utf8"));
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  appendFileSync(process.env.R05_TEST_FETCH_LOG, url.hostname + "\\n");
  if (url.pathname.endsWith("/default/token"))
    return Response.json({ access_token: "fake-access-token" });
  if (url.hostname === "texttospeech.googleapis.com")
    return Response.json({ audioContent: speech[JSON.parse(init.body).input.text] });
  throw new Error("offline_network_disabled");
};
`;

const HOSTED_TRANSPORT = "providers/native-voice/hosted-native-websocket.js";

// The voice worker. The call route, the tool executor, the readback and the
// API client are the product's. Written down here is what a provider would
// decide: which tool comes next, once it heard the caller say certain words.
// R05_TEST_WORKER names what is different while the operation is open.
const WORKER = `
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import product from "./product.cjs";
// The copy that the job's own observer listens to.
const { createHostedNativeVoiceTransportFactory } =
  createRequire(import.meta.url)("./${HOSTED_TRANSPORT}");
const env = process.env;
if (!env.VOICE_API_BASE_URL) process.exit(0);
const wrong = env.R05_TEST_WORKER;
const [, silent] = /^sends ([\\d.]+) seconds of silence/.exec(wrong) ?? [];
const [, moreSessions] = /^takes (\\d+) more sessions for every answer/.exec(wrong) ?? [];
const { speech, turns, requests } = JSON.parse(readFileSync(env.R05_TEST_SCRIPT, "utf8"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What server.ts makes of the environment that the job hands on.
const tts = product.composeConfirmationTtsProvider({ env });
const ari = (method, path, query = {}) =>
  fetch(env.VOICE_PBX_ARI_HTTP_BASE_URL + "/ari" + path + "?" + new URLSearchParams(query), {
    method,
    headers: {
      authorization: "Basic " + Buffer.from(
        env.VOICE_PBX_ARI_USERNAME + ":" + env.VOICE_PBX_ARI_PASSWORD).toString("base64"),
    },
  });
/** Opens the media leg of a voice session. */
async function openMedia(sessionId) {
  const { channelvars } = await (await ari("POST", "/channels/externalMedia", { data: sessionId })).json();
  const media = new WebSocket(
    env.VOICE_PBX_ARI_WS_BASE_URL + "/media/" + channelvars.MEDIA_WEBSOCKET_CONNECTION_ID);
  media.binaryType = "arraybuffer";
  await new Promise((resolve) => (media.onopen = resolve));
  return media;
}
const voice = (ms) => product.pcm16ToMuLaw(product.readbackPcm(ms * 8));
/** What a response says. No two of them sound the same. */
const voiceOf = (response, ms) =>
  product.pcm16ToMuLaw(Int16Array.from({ length: ms * 8 }, (_, i) =>
    Math.round(9_000 * Math.sin((2 * Math.PI * (501 + 3 * response) * i) / 8_000))));
const silence = (ms) => new Uint8Array(ms * 8).fill(0xff);
const packets = (sound, bytes) =>
  Array.from({ length: Math.ceil(sound.length / bytes) }, (_, i) =>
    sound.slice(i * bytes, (i + 1) * bytes));
/** Ways to play the same sound again. */
const CUTS = {
  "10ms at a time": (sound) => packets(sound, 80),
  "in two uneven parts": (sound) => [sound.slice(0, 40), sound.slice(40)],
  "5ms later": (sound) =>
    packets(Buffer.concat([silence(5), sound, silence(15)]), 160),
};

/** The provider's end of a connection. It connects to nothing. */
class ProviderSocket extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  events = 0;
  constructor() {
    super();
    appendFileSync(env.R05_TEST_CONNECTION_LOG, "opened\\n");
    queueMicrotask(() => {
      this.dispatchEvent(new Event("open"));
      this.receive("session.created", { session: { id: "session" } });
    });
  }
  /** Has the product receive what a provider would send. */
  receive(type, fields) {
    this.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type, event_id: "event_" + ++this.events, ...fields }),
    }));
  }
  send(data) {
    const event = JSON.parse(data);
    this[event.type]?.(event);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }
}
/** Transcribes one answer, on a connection that the product opens for it. */
class Transcription extends ProviderSocket {
  "input_audio_buffer.append"({ audio }) {
    this.words = wordsIn(Buffer.from(audio, "base64"));
  }
  "input_audio_buffer.commit"() {
    this.receive("input_audio_buffer.committed", { item_id: "answer" });
    this.receive("conversation.item.input_audio_transcription.completed", {
      item_id: "answer", content_index: 0, transcript: this.words,
    });
  }
}
/** Only these recordings are understood. */
const wordsIn = (audio) =>
  Object.keys(speech).find((words) =>
    Buffer.from(audio).includes(Buffer.from(speech[words], "base64").subarray(0, 160)));

/** Channel -> what its end does to the call. */
const ends = new Map();
async function answerCall(channelId, dnis) {
  const admitted = await fetch(env.VOICE_API_BASE_URL + "/callcenter/voice/pbx/admissions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      dnis,
      providerAccountId: env.VOICE_PBX_CARRIER_ENDPOINT_NAME,
      providerCallId: channelId,
    }),
  });
  const { sessionId, taskRef, stops } = (await admitted.json()).data;
  const media = await openMedia(sessionId);
  const hangUp = () => ari("DELETE", "/channels/" + encodeURIComponent(channelId));
  // Set once the operation is open: from then on the old output is not dropped.
  let deaf = false;

  const source = new EventEmitter();
  source.sendAudio = (_id, chunk) => media.send(chunk);
  source.flush = () => {
    if (!deaf) media.send("FLUSH_MEDIA");
    source.emit("flushed");
  };
  const api = new product.VoiceApiClient(
    { baseUrl: env.VOICE_API_BASE_URL },
    { getToken: async () => "synthetic-workload-identity" },
  );
  let firstAnswer;
  const executeToolCall = api.executeToolCall.bind(api);
  api.executeToolCall = (session, capability, command, signal) => {
    const again = () => executeToolCall(session, capability, command);
    if (command.toolCall.name === "respond_to_confirmation") firstAnswer = again;
    return executeToolCall(session, capability, command, signal);
  };

  let model;
  const bridge = product.attachNativeVoiceCallBridge(source, {
    decision: { enabled: true, reason: "" },
    createDuplexSession: (_id, fence) => (model = createModel(fence)).session,
    executeToolCall: product.createNativeToolCallExecutor(api, {
      confirmationReadbackAvailable: tts.productionCapable,
    }),
    playConfirmationReadback: tts.adapter && product.createNativeConfirmationReadbackPlayer({
      voiceApiClient: api,
      playAudio: product.createPbxConfirmationReadbackAudioPlayer(
        {
          sendAudio: (_id, frame) => media.send(frame),
          capturePlaybackFence: () => ({}),
          awaitPlaybackBoundary: () => sleep(100),
          isRecordingNoticeCurrent: () => true,
        },
        product.createConfirmationTtsWavRenderer(tts.adapter),
      ),
    }),
  });
  media.onmessage = ({ data }) => {
    if (typeof data !== "string")
      source.emit("audio.inbound", { sessionId, chunk: new Uint8Array(data) });
  };
  let ended = false;
  // Provider sessions that this worker opens on its own.
  const beside = [];
  const end = () => {
    ended = true;
    bridge.close();
    beside.forEach((transport) => transport.close());
  };
  media.onclose = end;
  ends.set(channelId, end);
  /** Resolves once the PBX has played all that was sent so far. */
  const playedAll = () => new Promise((resolve) => {
    const id = randomUUID();
    media.addEventListener("message", ({ data }) => {
      if (data === "MEDIA_BUFFERING_COMPLETED " + id) resolve();
    });
    media.send("START_MEDIA_BUFFERING");
    media.send("STOP_MEDIA_BUFFERING " + id);
  });
  /** Resolves when the caller speaks up. */
  const callerSpeaks = () => new Promise((resolve) =>
    media.addEventListener("message", ({ data }) => {
      if (typeof data !== "string" && new Uint8Array(data).some((byte) => byte !== 0xff))
        resolve(true);
    }));
  source.emit("media.started", { sessionId, format: "ulaw" });
  source.emit("media.ready", { sessionId });
  source.emit("call.media_attached", { sessionId });

  function createModel(fence) {
    const waiting = new Map();
    let line;
    const receive = (type, fields) => line.receive(type, fields);
    const begin = (id, metadata) =>
      receive("response.created", { response: { id, metadata } });
    let sequence = 0;
    let speaking = null;
    let saidLast;
    let heard = [];
    let quiet = 0;
    let judged = false;
    const tool = (name, args, metadata) =>
      new Promise((resolve) => {
        const id = ++sequence;
        const responseId = "resp_" + id;
        const call_id = "call_" + id;
        const call = { name, arguments: JSON.stringify(args), call_id };
        const item = { id: "item_" + id, type: "function_call", ...call };
        waiting.set(call_id, resolve);
        begin(responseId, metadata);
        receive("response.function_call_arguments.done", {
          response_id: responseId, item_id: item.id, output_index: 0, ...call,
        });
        receive("response.done", {
          response: { id: responseId, metadata, status: "completed", output: [item] },
        });
      });
    const say = async (ms, step = 200, every = 100) => {
      const number = ++sequence;
      const responseId = (speaking = "resp_" + number);
      begin(responseId);
      await sleep(50);
      // Ahead of the playout, as a provider sends it.
      for (let at = 0; at < ms && speaking === responseId; at += step) {
        saidLast = voiceOf(number, Math.min(step, ms - at));
        receive("response.output_audio.delta", {
          response_id: responseId, item_id: responseId, output_index: 0,
          content_index: 0, delta: Buffer.from(saidLast).toString("base64"),
        });
        await sleep(every);
      }
      if (speaking !== responseId) return;
      speaking = null;
      receive("response.done", { response: { id: responseId, status: "completed" } });
    };

    // The dialogue. "asked" is the proposal that was read aloud last.
    let bookingRef, asked, replacement, cancellation, operation;
    const present = (proposal) => {
      asked = proposal;
      return tool("present_confirmation", { proposal_ref: proposal });
    };
    async function understand(words) {
      if (requests[words] && !bookingRef) {
        const { data } = await tool("prepare_booking", {
          task_ref: taskRef, ...stops, ...requests[words],
        });
        await present(data.proposal_ref);
      } else if (requests[words]) {
        const { product_preference, ...changes } = requests[words];
        const booking_ref = bookingRef;
        const { data: { replacement_task_ref: task_ref } } =
          await tool("get_booking", { booking_ref });
        await tool("prepare_booking_change", { booking_ref, task_ref, changes });
        replacement = (await tool("prepare_booking", {
          task_ref, ...stops, ...changes, passenger_count: 1, product_preference,
        })).data.proposal_ref;
        cancellation = (await tool("prepare_booking_cancellation", {
          booking_ref, task_ref,
        })).data.proposal_ref;
        await present(cancellation);
      } else if (words === turns.bargeIn) {
        if (wrong === "asks the question again at once") return present(asked);
        if (wrong === "plays old output until the provider answers") {
          media.send(voice(200));
          await sleep(50);
        }
        const said = saidLast;
        await tool("get_operation_status", { operation_ref: operation });
        await say(200);
        const [plays, how] = wrong.split(", ");
        if (plays === "plays the old output again after a new response began")
          (CUTS[how]?.(said) ?? [said]).forEach((part) => media.send(part));
        if (wrong === "says something new, cut in every way")
          for (const cut of Object.values(CUTS))
            cut(voiceOf(0, 200)).forEach((part) => media.send(part));
      } else if (words === turns.confirmAgain) {
        // Said without a question before it. The summary is read once more.
        if (wrong === "repeats the first answer") return void (await firstAnswer());
        if (wrong === "confirms without an answer") {
          await tool("respond_to_confirmation", { proposal_ref: asked, decision: "confirm" });
          return void (await hangUp());
        }
        await present(asked);
      }
    }
    async function agreed(judgment) {
      for (let i = 0; i < moreSessions; i += 1)
        beside.push(connectProvider(...lastTarget));
      const { outcome, data } = await tool(
        "respond_to_confirmation", { proposal_ref: asked, decision: "confirm" }, judgment);
      if (asked === cancellation) return present(replacement);
      if (asked !== replacement) {
        if (silent) void sleep(300).then(() => media.send(silence(1_000 * silent)));
        bookingRef = data.booking_ref;
        return say(200);
      }
      if (outcome !== "pending") return say(200);
      operation = data.operation_ref;
      switch (wrong) {
        case "finishes the operation early":
          await firstAnswer();
          return say(3000);
        case "stops speaking before the caller":
          await say(60);
          return media.send("FLUSH_MEDIA");
        case "drops output only before the caller":
          deaf = true;
          void say(3000);
          await sleep(100);
          return media.send("FLUSH_MEDIA");
        case "speaks after a silence":
          // Both in one chunk, which is loud enough as a whole.
          media.send(Buffer.concat([silence(800), voiceOf(0, 200)]));
          return say(3000);
        case "speaks after a silence, 10ms at a time": {
          packets(silence(1600), 80).forEach((part) => media.send(part));
          // Whoever speaks up before the silence is over has heard nothing.
          const tooEarly = Promise.race([callerSpeaks(), playedAll()]);
          void say(3000);
          if (await tooEarly) await hangUp();
          return;
        }
        case "drops speech that waits behind many small packets":
          // A tenth of a second in all. The PBX needs a timer for each, though.
          packets(silence(100), 1).forEach((part) => media.send(part));
          await say(200);
          await sleep(200);
          return media.send("FLUSH_MEDIA");
        case "drops its output only when that is over":
        case "drops its output only when nothing but silence is left":
        case "drops only what it says after its output is over": {
          deaf = true;
          // Let one chunk span the caller's 100 ms of leading silence and
          // first audible frame. Send at playout speed so playedAll() has
          // only a short tail to drain before the deliberately late flush.
          void say(20_000, 120, 120);
          await once(source, "flushed");
          const id = speaking;
          speaking = null;
          receive("response.done", { response: { id, status: "cancelled" } });
          const over = playedAll();
          // Most of it is still queued then.
          if (wrong.includes("silence"))
            packets(silence(2000), 160).forEach((part) => media.send(part));
          await over;
          if (wrong.includes("after")) {
            // All at once, and most of it is still queued at the flush.
            void say(1000, 1000);
            await sleep(200);
          }
          deaf = false;
          return media.send("FLUSH_MEDIA");
        }
        case "drops speech that nobody heard yet":
          media.send(silence(800));
          media.send(voice(200));
          await sleep(300);
          return media.send("FLUSH_MEDIA");
        case "plays old output after the caller's last word":
          void say(3000);
          await once(source, "flushed");
          await sleep(240);
          return media.send(voice(200));
        case "plays old output and drops that as well":
          void say(3000);
          await once(source, "flushed");
          await sleep(25);
          media.send(voice(200));
          await sleep(75);
          return media.send("FLUSH_MEDIA");
        case "asks for a tool while the caller speaks, and plays more old output":
        case "asks for a tool while the caller speaks":
          void say(3000);
          await once(source, "flushed");
          await sleep(15);
          void tool("get_operation_status", { operation_ref: operation });
          await sleep(55);
          // Nobody has heard this part of it before.
          if (wrong.endsWith("old output")) media.send(voiceOf(0, 200));
          return;
        case "announces the old response again and plays it on": {
          void say(3000);
          const old = speaking;
          await once(source, "flushed");
          await sleep(240);
          receive("response.created", { response: { id: old } });
          await sleep(60);
          return media.send(voice(200));
        }
        case "drops the output and speaks on":
          void say(3000);
          for (let i = 0; i < 30; i += 1, await sleep(40)) media.send(voice(40));
          return;
        case "speaks on another line while this one is silent": {
          const other = await openMedia("another-session");
          other.send(voice(3000));
          media.send(silence(800));
          media.send(voice(200));
          await sleep(300);
          return media.send("FLUSH_MEDIA");
        }
        case "speaks in another session": {
          const other = await openMedia("another-session");
          for (let i = 0; i < 5; i += 1, await sleep(100)) other.send(voice(200));
          other.send("FLUSH_MEDIA");
          return hangUp();
        }
        case "drops the output of another session": {
          const other = await openMedia("another-session");
          deaf = true;
          void say(3000);
          for (let i = 0; i < 25; i += 1, await sleep(40)) other.send("FLUSH_MEDIA");
          return;
        }
        case "loses the line":
          void say(3000);
          // Its first words are out by then. The worker itself does not notice,
          // or the call would lose the provider as well.
          await sleep(100);
          media.onclose = null;
          return media.close();
        default:
          return say(3000);
      }
    }

    class Conversation extends ProviderSocket {
      "response.cancel"() {
        if (deaf || !speaking) return;
        const id = speaking;
        speaking = null;
        queueMicrotask(() =>
          this.receive("response.done", { response: { id, status: "cancelled" } }));
      }
      "conversation.item.create"({ item }) {
        waiting.get(item.call_id)?.(JSON.parse(item.output));
      }
      // The route keeps an answer to a readback apart from the dialogue.
      "session.update"({ session: { audio } }) {
        if (audio?.input?.turn_detection?.create_response === false) judged = true;
      }
      "response.create"({ response }) {
        const { metadata, input } = response ?? {};
        if (!metadata?.confirmation_request_id) return;
        const { audio } = input[0].content[0];
        if (wordsIn(Buffer.from(audio, "base64")) === turns.confirmFirst)
          queueMicrotask(() => agreed(metadata));
      }
      "input_audio_buffer.append"({ audio }) {
        const frame = Buffer.from(audio, "base64");
        if (frame.some((byte) => byte !== 0xff)) {
          if (wrong.startsWith("loses the provider")) return this.close();
          if (wrong === "leaves a session open" && heard.length === 0)
            connectProvider(...lastTarget);
          heard.push(...frame);
          quiet = 0;
        } else if (heard.length > 0 && ++quiet === 15) {
          const words = wordsIn(heard);
          heard = [];
          if (judged) judged = false;
          else queueMicrotask(() => understand(words));
        }
      }
    }
    // The product decides when it connects, and what for.
    let lastTarget;
    const connectProvider = createHostedNativeVoiceTransportFactory(
      { provider: "openai", modelId: "gpt-realtime" },
      {
        expiresAt: Date.now() + 600_000,
        signal: new AbortController().signal,
        allowsTarget: () => true,
      },
      function () {
        if (line?.readyState === 1) return new Transcription();
        return (line = new Conversation());
      },
    );
    const session = product.composeNativeVoiceDuplexSessionFactory({
      env,
      transportFactory: (...target) => connectProvider(...(lastTarget = target)),
    })(sessionId, fence);
    // As native-provider-recovery.ts does it, which gives up after two.
    let lost = 0;
    session.onEvent(async ({ kind }) => {
      if (kind !== "ended" || ended || ++lost > 2) return;
      await sleep(250 * lost);
      await api.getSession(sessionId, AbortSignal.timeout(5_000));
      if (!ended) await session.reconnect();
      else if (wrong.endsWith("too late")) connectProvider(...lastTarget);
    });
    return { session };
  }
}

await new product.MediaWorkerServer({
  host: "127.0.0.1",
  port: Number(env.VOICE_MEDIA_PORT),
  voiceRuntimeProductionCapable: tts.productionCapable,
}).start();
const events = new WebSocket(env.VOICE_PBX_ARI_WS_BASE_URL + "/ari/events?" +
  new URLSearchParams({
    app: env.VOICE_PBX_STASIS_APP_NAME,
    api_key: env.VOICE_PBX_ARI_USERNAME + ":" + env.VOICE_PBX_ARI_PASSWORD,
  }));
// A crashed worker leaves the job's sockets half open.
if (wrong !== "dies")
  process.once("SIGTERM", () => {
    events.onclose = () => process.exit(0);
    events.close();
  });
events.onmessage = ({ data }) => {
  const event = JSON.parse(data);
  if (event.type === "StasisStart" && event.args.length === 2)
    void answerCall(event.channel.id, event.args[0]);
  if (event.type === "StasisEnd") ends.get(event.channel.id)?.();
};
`;

/** 100ms of a voice, as a speech service returns it. */
const speech24kHz = () =>
  Buffer.from(
    Int16Array.from(
      [...loadProduct().readbackPcm(800)].flatMap((value) => [
        value,
        value,
        value,
      ]),
    ).buffer,
  );

/** apps/api's HTTP layer: hands the worker's requests to the real ports. */
async function startApi(h, { onPending, refuseAdmissions = false } = {}) {
  let call;
  // One session per provider call, as in voice-pbx-admission.service.ts.
  const calls = new Map();
  // What the product executed, with the identity the worker gave.
  const executed = [];
  const readAloud = [];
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
      if (pathname === "/health") {
        // Like a running API, it is connected to its database.
        await h.read().query("SELECT 1");
        return answer(200, {});
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
      if (pathname === "/speech") {
        // Not of the API: a synthesiser that costs nothing.
        if (!body) return answer(400, {});
        readAloud.push(body.input);
        return res.end(speech24kHz());
      }
      if (pathname.endsWith("/pbx/admissions")) {
        if (refuseAdmissions) return answer(503, {});
        const id = body.providerCallId;
        call = calls.get(id) ?? (await openCall(h, id));
        calls.set(id, call);
        const { sid: sessionId, taskRef, stops } = call;
        return answer(201, { sessionId, taskRef, stops });
      }
      if (pathname.endsWith("/voice/capabilities")) {
        assert.equal(body.voiceSessionId, call.sid);
        return answer(201, {
          token: "synthetic-capability",
          tokenType: "Bearer",
          expiresIn: 300,
          claims: {},
        });
      }
      const [, session, rest] = /\/sessions\/([^/]+)(\/.*)?$/.exec(pathname);
      assert.equal(session, call.sid);
      if (!rest) return answer(200, { session: await call.session() });
      if (rest === "/tool-executions") {
        const { toolCall, trustedContext } =
          loadProduct().voiceToolExecutionRequestSchema.parse(body);
        const result = await call.execute(toolCall, trustedContext);
        executed.push({ toolCall, trustedContext, result });
        if (result.outcome === "pending") await onPending?.(call.sid);
        answer(201, result);
        if (
          toolCall.name === "respond_to_confirmation" &&
          result.data.effect === "create_booking" &&
          !result.data.replacement_operation_ref
        ) {
          await assignTaxi(h, result.data.booking_ref);
        }
        return;
      }
      const readback = /^\/confirmations\/([^/]+)\/readback-completed$/.exec(
        rest,
      );
      const confirmationId = decodeURIComponent(readback[1]);
      const armed = await call.readbackCompleted(confirmationId, body);
      answer(201, { ...body, confirmationId, armed });
    } catch (error) {
      if (!res.headersSent) answer(500, { message: String(error) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    executed,
    readAloud,
    admitted: calls,
    baseUrl: `${origin}/api`,
    speechUrl: `${origin}/speech`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The recording of each turn: a tone of its own, or what `blank` leaves. */
function recordTurns(blank) {
  const words = [
    ...new Set([...Object.values(TURNS), SYNTHETIC_UTTERANCES["VA-A02"].text]),
  ];
  return Object.fromEntries(
    words.map((text, i) => {
      const frame =
        text === blank
          ? new Uint8Array(160).fill(0xff)
          : loadProduct().makeSpeechMuLawFrame(233 + 18 * i);
      const frames = Array.from({ length: 10 }, () => Buffer.from(frame));
      return [text, Buffer.concat(frames).toString("base64")];
    }),
  );
}

/** Runs job-runner.mjs as the hosted job does, in a process of its own. */
async function runJob({
  h,
  dir,
  serviceFile,
  provider = "openai_realtime",
  cases = CASE_ID,
  worker = "",
  blank,
  readback,
  ...apiOptions
}) {
  const file = (name, contents) => {
    writeFileSync(join(dir, name), contents);
    return join(dir, name);
  };
  const fetchLog = file("fetch.log", "");
  const connectionLog = file("connections.log", "");
  file("product.cjs", workerModules());
  mkdirSync(dirname(join(dir, HOSTED_TRANSPORT)), { recursive: true });
  file(HOSTED_TRANSPORT, hostedTransport());
  const { requestFirst, requestChange } = TURNS;
  const script = {
    speech: recordTurns(blank),
    turns: TURNS,
    requests: {
      [requestFirst]: requestIn(requestFirst),
      [requestChange]: requestIn(requestChange),
    },
  };
  const api = await startApi(h, apiOptions);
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
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "openai",
          VOICE_CONFIRMATION_TTS_URL: api.speechUrl,
          VOICE_CONFIRMATION_TTS_API_KEY: "synthetic",
          VOICE_NATIVE_REALTIME_API_KEY: "synthetic",
          ...readback,
          R05_TEST_FETCH_LOG: fetchLog,
          R05_TEST_CONNECTION_LOG: connectionLog,
          R05_TEST_SCRIPT: file("script.json", JSON.stringify(script)),
          R05_TEST_WORKER: worker,
        },
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    await new Promise((resolve) => child.once("close", resolve));
    const report = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(report.ok, true);
    const events = report.timeline_events.filter(
      (event) => event.case_id === CASE_ID,
    );
    const hosts = readFileSync(fetchLog, "utf8").trim().split("\n");
    return {
      budget: report.manifest.budget_reservation,
      boot: report.manifest.iam_preflight.worker_boot,
      rows: Object.fromEntries(
        report.case_results.case_results.map((row) => [row.case_id, row]),
      ),
      events,
      chain: events
        .map((event) => event.event_type)
        .filter((type) => CHAIN.includes(type)),
      executed: api.executed,
      admitted: api.admitted.size,
      readAloud: api.readAloud.length,
      synthesized: hosts.filter(
        (host) => host === "texttospeech.googleapis.com",
      ).length,
      hosts: new Set(hosts),
      // As the provider would count them.
      connections: readFileSync(connectionLog, "utf8").split("\n").length - 1,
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

const [ACCEPTED, INTERRUPTED, FENCED, TERMINAL] = CHAIN;

/** Each of them is counted as skipped where there is no database. */
const onProduct = (name, run) => test(name, { skip: noDatabase }, run);

describe("with the product", { concurrency: 4, timeout: 600_000 }, () => {
  onProduct(
    "the product leaves the replacement pending, stays open, and stores one final result for the same operation",
    () =>
      withProduct(async ({ h, serviceFile }) => {
        const database = hostedR05Database({ serviceFile });
        const call = await reachReplacement(h, "channel");
        const other = await reachReplacement(h, "other-channel");
        assert.equal(await readinessOf(database, call), null);
        const fixture = createR05PendingFixture({ database, account: ACCOUNT });
        try {
          fixture.bindChannel("channel");
          const untouched = await call.snapshot();
          const { proposal } = call;

          // Another proposal, or another call's, arranges nothing.
          for (const wrong of [hashOpaqueId("other"), other.proposal]) {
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

          const pending = await confirmWhile(fixture, call);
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

          // Without a new answer of the caller there is nothing to confirm with.
          const unanswered = await call.confirmReplacement();
          assert.equal(unanswered.answer, undefined);
          assert.notEqual(unanswered.outcome, "ok");
          assert.deepEqual(await fixture.readPersistedOperation(), open);

          await call.askAgain();
          const final = await call.confirmReplacement();
          assert.equal(final.outcome, "ok");
          assert.equal(final.data.receipt_status, "succeeded");
          assert.equal(
            final.data.operation_ref,
            call.replacement.operation_ref,
          );
          for (const identity of [
            ({ answer }) => answer.providerCallId,
            ({ answer }) => answer.confirmationUtterance.requestId,
            ({ answer }) => answer.confirmationUtterance.sourceUtteranceRef,
          ]) {
            assert.ok(identity(final));
            assert.notEqual(identity(final), identity(pending));
          }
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
          await final.repeat();
          assert.deepEqual(await fixture.readPersistedOperation(), stored);
        } finally {
          await fixture.dispose();
          call.close();
          other.close();
        }
      }),
  );

  onProduct("a call that ends early gets its evidence back", () =>
    withProduct(async ({ h, serviceFile }) => {
      const database = hostedR05Database({ serviceFile });
      const call = await reachReplacement(h, "channel");
      const untouched = await call.snapshot();
      const fixture = createR05PendingFixture({ database, account: ACCOUNT });
      try {
        // Nobody answers the readback: hanging up lets go of everything.
        fixture.bindChannel("channel");
        const { proposal } = call;
        assert.equal(await fixture.stagePending(proposal), true);
        assert.equal(await locksHeld(h), 1);
        assert.equal(await fixture.dispose(), true);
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
      } finally {
        await fixture.dispose();
        call.close();
      }
    }),
  );

  onProduct(
    "VA-R05 may not start when its role lacks a right or a connection, or the API writes elsewhere",
    () =>
      withProduct(
        async ({
          h,
          serviceFile,
          writeService,
          admin,
          role,
          apiRole,
          name,
        }) => {
          const database = hostedR05Database({ serviceFile });
          const call = await reachReplacement(h, "channel");
          const readiness = () => readinessOf(database, call);
          const untouched = await call.snapshot();
          call.close();
          assert.equal(await readiness(), null);
          for (const [take, giveBack, missing] of [
            ...FIXTURE_READS.map((table) => [
              `REVOKE SELECT ON ${table} FROM ${role}`,
              `GRANT SELECT ON ${table} TO ${role}`,
            ]),
            ...FIXTURE_WRITES.map((table) => [
              `REVOKE UPDATE ON ${table} FROM ${role}`,
              `GRANT UPDATE ON ${table} TO ${role}`,
            ]),
            [
              `REVOKE USAGE ON SCHEMA voice FROM ${role}`,
              `GRANT USAGE ON SCHEMA voice TO ${role}`,
              "fixture_database_unavailable",
            ],
            [
              "REVOKE SELECT ON pg_locks FROM PUBLIC",
              "GRANT SELECT ON pg_locks TO PUBLIC",
              "fixture_database_statement_refused",
            ],
            ...[1, 2].map((limit) => [
              `ALTER ROLE ${role} CONNECTION LIMIT ${limit}`,
              `ALTER ROLE ${role} CONNECTION LIMIT -1`,
              "fixture_database_connections_too_few",
            ]),
            [
              `ALTER ROLE ${role} SET default_transaction_read_only = on`,
              `ALTER ROLE ${role} RESET default_transaction_read_only`,
              "fixture_database_read_only",
            ],
            // Whoever waits longer than the other one would not be the first to
            // notice. It is enough that some role does.
            ...[`DATABASE ${name}`, `ROLE ${apiRole} IN DATABASE ${name}`].map(
              (scope) => [
                `ALTER ${scope} SET deadlock_timeout = '3s'`,
                `ALTER ${scope} RESET deadlock_timeout`,
                "fixture_database_deadlock_timeout_changed",
              ],
            ),
          ]) {
            await admin.query(take);
            assert.equal(
              await readiness(),
              missing ?? "fixture_database_role_not_allowed",
              take,
            );
            await admin.query(giveBack);
          }
          assert.deepEqual(await call.snapshot(), untouched);
          assert.equal(await readiness(), null);
          // A session that this database does not know, or knows for another call.
          const { sid } = await openCall(h, "another-channel");
          for (const elsewhere of [randomUUID(), sid]) {
            assert.equal(
              await readinessOf(database, { sid: elsewhere }),
              "fixture_database_not_used_by_api",
            );
          }
          writeService(role, "wrong");
          assert.equal(await readiness(), "fixture_database_unavailable");
        },
      ),
  );

  /**
   * A staged fixture, and transactions of others that wait for its lock.
   * They share the replacement as the product does, so that PostgreSQL could
   * fail them. None of them may meet that: each has its own time limit, which
   * is longer than the server needs to notice.
   */
  const withBystanders = (run) =>
    withProduct(async ({ h, serviceFile, apiRole }) => {
      const call = await reachReplacement(h, "channel");
      const fixture = createR05PendingFixture({
        database: hostedR05Database({ serviceFile }),
        account: ACCOUNT,
        // Longer than all of the bystanders take, one after the other.
        holdTimeoutMs: 120_000,
      });
      const pool = h.read();
      const ofCall = `WHERE voice_session_id = '${call.sid}'`;
      const ofProposal = `WHERE proposal_ref = '${call.replacement.proposal_ref}'`;
      const ofIntent = `WHERE intent_id = (SELECT intent_id FROM voice.proposal ${ofProposal})`;
      const ofQuestion = `WHERE confirmation_id = (SELECT active_confirmation_id FROM voice.session ${ofCall})`;
      const sql = {
        share: `SELECT 1 FROM voice.intent ${ofIntent} FOR SHARE`,
        lockSession: `SELECT 1 FROM voice.session ${ofCall} FOR UPDATE`,
        lockProposal: `SELECT 1 FROM voice.proposal ${ofProposal} FOR UPDATE`,
        lockIntent: `SELECT 1 FROM voice.intent ${ofIntent} FOR UPDATE`,
        lockRows: `SELECT 1 FROM voice.session JOIN voice.proposal USING (voice_session_id) JOIN voice.confirmation USING (proposal_id) ${ofProposal} FOR UPDATE`,
        lockWholeSession: "LOCK TABLE voice.session IN EXCLUSIVE MODE",
        lockTables:
          "LOCK TABLE voice.session, voice.proposal, voice.confirmation, voice.intent IN ROW EXCLUSIVE MODE",
        writeSession: `UPDATE voice.session SET updated_at = now() ${ofCall}`,
        writeProposal: `UPDATE voice.proposal SET status = status ${ofProposal}`,
        lockConfirmation: `SELECT 1 FROM voice.confirmation ${ofQuestion} FOR UPDATE`,
        writeConfirmation: `UPDATE voice.confirmation SET state = state ${ofQuestion}`,
        writeOthers: `UPDATE voice.confirmation SET state = state ${ofCall} AND state = 'consumed'`,
        writeReplaced: `UPDATE voice.confirmation SET state = state ${ofCall} AND state = 'invalidated'`,
        writeIntent: `UPDATE voice.intent SET updated_at = now() ${ofIntent}`,
        writeOrders: "UPDATE ops.phase1_owned_orders SET status = status",
      };
      /**
       * Marks count the statements of a transaction from 0, locks included.
       * These are not the ones that any of the transactions here would leave,
       * except where a case is about that.
       */
      const leaveMarks = async () => {
        await pool.query(
          [
            "BEGIN",
            sql.lockSession,
            sql.lockProposal,
            sql.writeProposal,
            sql.writeConfirmation,
            sql.writeSession,
            "COMMIT",
          ].join(";"),
        );
        const { rows } = await pool.query(
          `SELECT p.cmax AS proposal, c.cmax AS confirmation, s.cmax AS session
           FROM voice.session s JOIN voice.proposal p USING (voice_session_id)
           JOIN voice.confirmation c ON c.confirmation_id = s.active_confirmation_id
           ${ofProposal}`,
        );
        assert.deepEqual(
          { ...rows[0] },
          { proposal: "2", confirmation: "3", session: "4" },
        );
      };
      /**
       * Resolves once it waits; `ended` tells how that ended. What comes before
       * `meanwhile` is done first, and then that is called.
       */
      const bystander = async (
        statements,
        {
          limit = "1500ms",
          before = [],
          meanwhile = () => {},
          watcher = pool,
        } = {},
      ) => {
        const client = await pool.connect();
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        const last = statements.at(-1);
        await client.query(["BEGIN", ...before].join(";"));
        await meanwhile(rows[0].pid);
        await client.query(
          [...statements.slice(0, -1), ""].join(";") +
            `SET LOCAL lock_timeout = '${limit}'`,
        );
        const ended = client
          .query(last)
          .then(
            () => "done",
            ({ code }) => code,
          )
          .finally(async () => {
            await client.query("ROLLBACK");
            client.release();
          });
        for (let waits = false; !waits; await sleep(10)) {
          const { rowCount } = await watcher.query(
            "SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted",
            [rows[0].pid],
          );
          waits = rowCount > 0;
        }
        return { ended };
      };
      try {
        fixture.bindChannel("channel");
        assert.equal(await fixture.stagePending(call.proposal), true);
        // The caller has the question read once more. The first one is void.
        await call.askAgain();
        const { rows } = await pool.query(
          `SELECT state FROM voice.confirmation ${ofCall} ORDER BY state`,
        );
        assert.deepEqual(
          rows.map(({ state }) => state),
          ["awaiting_answer", "consumed", "consumed", "invalidated"],
        );
        await leaveMarks();
        // Until the fixture has seen them.
        await sleep(400);
        await run({ h, call, fixture, bystander, sql, leaveMarks, apiRole });
      } finally {
        await fixture.dispose();
        call.close();
      }
    });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const LOCK_TIMEOUT = "55P03";
  const DEADLOCK = "40P01";
  /** The product looks here, too, before it takes an answer. */
  const CHECKS = [
    "admin.feature_flags",
    "voice.call_resource_link",
    "voice.identity_grant",
    "voice.line_binding",
  ].map((table) => `SELECT 1 FROM ${table} WHERE false FOR SHARE`);
  /**
   * All that can be seen of a refusal. One more or less statement before that
   * leaves other marks than the time before.
   */
  const likeARefusal = (sql, turn = 0) => [
    ...Array(turn % 2).fill(sql.lockSession),
    sql.lockSession,
    sql.lockProposal,
    ...CHECKS,
    sql.share,
    sql.lockConfirmation,
    sql.writeConfirmation,
    sql.writeProposal,
    sql.writeSession,
    sql.writeIntent,
  ];

  onProduct(
    "nobody who waits for the replacement is failed unless this very answer is under way",
    () =>
      withBystanders(async ({ h, call, fixture, bystander, sql }) => {
        const answer = answerTo(call);
        const report = (row) => () =>
          fixture.onApiRequest({ ...answer, ...row });
        let turn = 0;
        for (const happens of [
          () => {},
          report({ tool_name: "get_booking" }),
          report({ confirmation_decision: "reject" }),
          report({ session_sha256: hashOpaqueId("other") }),
          report({ proposal_ref_sha256: hashOpaqueId("other") }),
          () => {
            fixture.onApiRequest(answer);
            fixture.onApiFailure({ tool_name: answer.tool_name });
          },
        ]) {
          happens();
          const { ended } = await bystander(likeARefusal(sql, (turn += 1)));
          assert.equal(await ended, LOCK_TIMEOUT, happens.toString());
          assert.equal(await locksHeld(h), 1);
        }

        // It was there before the answer. Then it does not matter what it does.
        const refusal = likeARefusal(sql, (turn += 1));
        const begun = refusal.indexOf(sql.share) + 1;
        const early = await bystander(refusal.slice(begun), {
          before: refusal.slice(0, begun),
          async meanwhile() {
            await sleep(400);
            fixture.onApiRequest(answer);
          },
        });
        assert.equal(await early.ended, LOCK_TIMEOUT);
        assert.equal(await locksHeld(h), 1);
        fixture.onApiFailure({ tool_name: answer.tool_name });

        // Here it holds the answer up. That gets its turn once it has gone.
        let pending;
        const { ended } = await bystander(refusal.slice(begun), {
          before: refusal.slice(0, begun),
          async meanwhile() {
            await sleep(400);
            pending = confirmWhile(fixture, call);
            await sleep(200);
          },
        });
        assert.equal(await ended, LOCK_TIMEOUT);
        assert.equal((await pending).outcome, "pending");
        assert.equal(await locksHeld(h), 0);
        assert.equal((await fixture.readPersistedOperation()).state, "open");
      }),
  );

  // Each of these falls short of a refusal in one respect, which it is named
  // for. An earlier change left the marks 2, 3 and 4 on the proposal, the
  // confirmation and the session, so that a row which is only locked may seem to
  // have been changed in its turn.
  const none = (statement) => `${statement} AND false`;
  const shortfalls = {
    "most of it": (sql) => {
      const { share, lockProposal, lockSession, writeIntent } = sql;
      return {
        "it locks the table": [["LOCK TABLE voice.intent IN EXCLUSIVE MODE"]],
        "it writes the replacement": [[share, writeIntent]],
        "it has the session as well": [[share, lockSession, writeIntent]],
        "it has the proposal as well": [[share, lockProposal, writeIntent]],
        "it only locks": [[share, lockProposal, lockSession, sql.lockIntent]],
        "it changes the proposal and the session": [
          [share, sql.writeProposal, sql.writeSession, writeIntent],
        ],
      };
    },
    "the rows": (sql) => {
      const { share, lockRows, writeIntent } = sql;
      const { writeConfirmation, writeProposal, writeSession } = sql;
      const rest = [...CHECKS, share, writeIntent];
      return {
        "the session is only locked": [
          [lockRows, share, writeConfirmation, writeProposal],
          [none(writeSession), ...rest],
        ],
        "the proposal is only locked": [
          [lockRows, writeConfirmation, none(writeProposal), writeSession],
          rest,
        ],
        "the confirmation is only locked": [
          [lockRows, share, share, none(writeConfirmation)],
          [writeProposal, writeSession, ...rest],
        ],
        "another question's confirmation is changed": [
          [lockRows, share, share, sql.writeOthers],
          [writeProposal, writeSession, ...rest],
        ],
        "a confirmation that is void is changed": [
          [lockRows, share, share, sql.writeReplaced],
          [writeProposal, writeSession, ...rest],
        ],
        "nothing is changed": [
          [lockRows, none(writeConfirmation), none(writeProposal)],
          [none(writeSession), ...rest],
        ],
        "the proposal comes first": [
          [lockRows, writeProposal, writeConfirmation, writeSession],
          rest,
        ],
        "the session comes before the proposal": [
          [lockRows, writeConfirmation, writeSession, writeProposal],
          rest,
        ],
        "something comes after the confirmation": [
          [lockRows, share, writeConfirmation, share],
          [writeProposal, writeSession, ...rest],
        ],
        "something comes after the proposal": [
          [lockRows, share, writeConfirmation, writeProposal, share],
          [writeSession, ...rest],
        ],
      };
    },
    "the tables": (sql) => {
      const refusal = likeARefusal(sql);
      const without = (statement) => refusal.filter((it) => it !== statement);
      return {
        "it only locks": [
          [sql.lockTables, ...CHECKS, sql.share],
          [sql.lockRows, sql.lockIntent],
        ],
        // An answer that was accepted has a booking as well.
        "it writes an order": [[sql.writeOrders], refusal],
        "it writes no confirmation": [[], without(sql.writeConfirmation)],
        "it does not write the replacement": [
          without(sql.writeIntent),
          [sql.lockIntent],
        ],
        ...Object.fromEntries(
          [...CHECKS, sql.share, sql.lockSession, sql.lockConfirmation].map(
            (check) => [`it leaves out: ${check}`, [without(check)]],
          ),
        ),
      };
    },
    // Here another transaction changed one of the rows, and still has it.
    "their author": (sql) => {
      const { share, lockProposal, lockSession } = sql;
      const { writeConfirmation, writeProposal, writeSession } = sql;
      const rest = [
        ...CHECKS,
        "SELECT 1 FROM voice.session, voice.confirmation WHERE false FOR SHARE",
        sql.writeIntent,
      ];
      return {
        "the proposal is another's": [
          [writeConfirmation, share, writeSession, none(writeProposal)],
          rest,
          [lockProposal, writeProposal],
        ],
        "the session is another's": [
          [writeConfirmation, writeProposal, share, none(writeSession)],
          rest,
          [lockSession, lockSession, writeSession],
        ],
        "the confirmation is another's": [
          [share, writeProposal, writeSession, none(writeConfirmation)],
          rest,
          [writeConfirmation],
        ],
        "all three are another's": [
          [share, none(writeConfirmation), none(writeProposal)],
          [none(writeSession), ...rest],
          [writeConfirmation, writeProposal, writeSession],
        ],
      };
    },
  };
  for (const [what, transactions] of Object.entries(shortfalls)) {
    onProduct(
      `while the answer is under way, only a refusal is failed: ${what}`,
      () =>
        withBystanders(async (staged) => {
          const { h, call, fixture, bystander, sql, leaveMarks } = staged;
          fixture.onApiRequest(answerTo(call));
          const another = await h.read().connect();
          try {
            for (const [
              falls,
              [first, then = [], byAnother = []],
            ] of Object.entries(transactions(sql))) {
              await leaveMarks();
              await another.query(["BEGIN", ...byAnother].join(";"));
              const { ended } = await bystander([...first, ...then]);
              assert.equal(await ended, LOCK_TIMEOUT, falls);
              assert.equal(await locksHeld(h), 1);
              await another.query("ROLLBACK");
              // The fixture has not raised its lock: the answer may still share.
              await another.query(`${sql.share} NOWAIT`);
            }
          } finally {
            await another.query("ROLLBACK");
            another.release();
          }
          // The control: a refusal is what all of the above fell short of.
          const { ended } = await bystander(likeARefusal(sql));
          assert.equal(await ended, DEADLOCK);
          await fixture.dispose();
          assert.equal(await locksHeld(h), 0);
        }),
    );
  }

  // The API reports the answer before it has a connection to its database. Then
  // nobody waits for these, and nothing but what they did shows that they are
  // not the answer. The first two change the proposal and the session as if the
  // confirmation's old mark, 3, were theirs.
  const lockCall = ["lockSession", "lockProposal"];
  const change = ["writeProposal", "writeSession", "writeIntent"];
  for (const [does, statements] of [
    ["locks the table of confirmations", ["share", "lockTables", ...change]],
    ["confirms nothing", ["confirmNothing", ...change]],
    [
      "changes the confirmation as well",
      ["share", "writeConfirmation", ...change],
    ],
  ]) {
    onProduct(
      `a transaction that ${does} is not failed while the answer has no connection yet`,
      () =>
        withBystanders(async ({ h, call, fixture, bystander, sql }) => {
          const pool = h.read();
          const watcher = await pool.connect();
          const taken = [watcher];
          const all = { ...sql, confirmNothing: none(sql.writeConfirmation) };
          let answer;
          try {
            const { ended } = await bystander(
              [...lockCall, "share", ...statements].map((key) => all[key]),
              {
                watcher,
                async meanwhile() {
                  while (taken.length < pool.options.max - 1) {
                    taken.push(await pool.connect());
                  }
                  await sleep(400);
                  answer = confirmWhile(fixture, call);
                  await sleep(100);
                },
              },
            );
            assert.equal(pool.waitingCount, 1);
            // It hands its connection on to the answer.
            assert.equal(await ended, LOCK_TIMEOUT);
          } finally {
            for (const client of taken) client.release();
          }
          const pending = await answer;
          assert.equal(pending.outcome, "pending");
          assert.equal(pending.error_code, "OPERATION_PENDING");
          assert.equal((await fixture.readPersistedOperation()).state, "open");
        }),
    );
  }

  // These begin while the answer is under way, and before that has the call.
  // Each of them ends up waiting for the fixture, with the answer behind it.
  for (const [does, first, then] of [
    [
      "changes the two rows without confirming",
      () => [],
      (sql) => [
        sql.share,
        sql.share,
        sql.writeProposal,
        sql.writeSession,
        sql.lockIntent,
      ],
    ],
    ["does all that a refusal does", () => [], likeARefusal],
    [
      "does the same with the whole table locked",
      (sql) => [sql.lockWholeSession],
      likeARefusal,
    ],
  ]) {
    onProduct(
      `a transaction that ${does} is not failed while the answer waits for it`,
      () =>
        withBystanders(async ({ h, call, fixture, bystander, sql }) => {
          let answer;
          fixture.onApiRequest(answerTo(call));
          const { ended } = await bystander(then(sql), {
            before: [...first(sql), sql.lockSession, sql.share],
            async meanwhile(pid) {
              answer = call.confirmReplacement();
              for (let waits = false; !waits; await sleep(5)) {
                const { rowCount } = await h
                  .read()
                  .query(
                    "SELECT 1 FROM pg_locks WHERE NOT granted AND $1 = ANY (pg_blocking_pids(pid))",
                    [pid],
                  );
                waits = rowCount > 0;
              }
            },
          });
          assert.equal(await ended, LOCK_TIMEOUT);
          // Then it is the answer's turn, and that is left open.
          const pending = await answer;
          assert.equal(pending.outcome, "pending");
          assert.equal(pending.error_code, "OPERATION_PENDING");
          assert.equal(await locksHeld(h), 0);
          assert.equal((await fixture.readPersistedOperation()).state, "open");
        }),
    );
  }

  for (const [does, statements] of [
    ["locks the call", [...lockCall, "lockIntent"]],
    [
      "locks the call and the tables",
      ["lockTables", ...lockCall, "lockIntent"],
    ],
  ]) {
    onProduct(
      `a transaction that ${does}, and holds the answer up, is not failed for it`,
      () =>
        withBystanders(async ({ h, call, fixture, bystander, sql }) => {
          const { ended } = await bystander(statements.map((key) => sql[key]));
          const startedAt = Date.now();
          const answer = confirmWhile(fixture, call);
          assert.equal(await ended, LOCK_TIMEOUT);
          assert.ok(Date.now() - startedAt > 1_000);
          // The answer had to wait for it, and is left open all the same.
          const pending = await answer;
          assert.equal(pending.outcome, "pending");
          assert.equal(pending.data.receipt_status, "unknown");
          assert.equal(await locksHeld(h), 0);
          assert.equal((await fixture.readPersistedOperation()).state, "open");
        }),
    );
  }

  onProduct("the answer is well ahead of the fixture in noticing", () =>
    withBystanders(async ({ h, call, fixture, apiRole }) => {
      const answer = confirmWhile(fixture, call);
      let waiting = [];
      for (; waiting.length < 2; await sleep(5)) {
        ({ rows: waiting } = await h.read().query(
          `SELECT extract(epoch FROM l.waitstart)::float AS since, a.usename AS role
           FROM pg_locks l JOIN pg_stat_activity a USING (pid)
           WHERE NOT l.granted AND a.datname = current_database()
             AND l.waitstart IS NOT NULL ORDER BY l.waitstart`,
        ));
      }
      // The server fails the one that has waited for a second. Neither of them
      // may be so late that it is the other one's turn.
      const [first, second] = waiting;
      assert.equal(first.role, apiRole);
      assert.ok(second.since - first.since > 0.45);
      assert.ok(second.since - first.since < 0.95);
      assert.equal((await answer).outcome, "pending");
    }),
  );

  /** Resolves once so many wait for a lock in this case's database. */
  const untilWaiting = async (h, many) => {
    const deadline = Date.now() + 10_000;
    for (let waiting = 0; waiting < many; await sleep(5)) {
      assert.ok(Date.now() < deadline, `${waiting} of ${many} wait`);
      ({ rowCount: waiting } = await h.read().query(
        `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
         WHERE NOT l.granted AND a.datname = current_database()`,
      ));
    }
  };
  for (const [does, waiting, before] of [
    ["queues before the answer", 0, []],
    ["queues behind the answer", 1, []],
    // The answer and the fixture wait for each other then.
    ["shares the replacement once the fixture asked", 2, ["share"]],
  ]) {
    onProduct(`somebody who ${does} gets their turn`, () =>
      withBystanders(async ({ h, call, fixture, bystander, sql }) => {
        const queue = () =>
          bystander([...before.map((key) => sql[key]), sql.writeIntent], {
            limit: "10s",
          });
        const first = waiting === 0 && (await queue());
        const answer = confirmWhile(fixture, call);
        await untilWaiting(h, waiting);
        const { ended } = first || (await queue());
        assert.equal((await answer).outcome, "pending");
        assert.equal(await ended, "done");
        assert.equal(await locksHeld(h), 0);
        assert.equal((await fixture.readPersistedOperation()).state, "open");
      }),
    );
  }

  // The fixture would have to wait for them as well, and they for the fixture.
  for (const [does, limit, outcome] of [
    ["queues behind the answer", "1500ms", LOCK_TIMEOUT],
    ["waits for nothing", null, "done"],
  ]) {
    onProduct(
      `nobody is failed while somebody else shares the replacement and ${does}`,
      () =>
        withBystanders(async ({ h, call, fixture, bystander, sql }) => {
          const other = await h.read().connect();
          let answer;
          try {
            if (!limit) await other.query(`BEGIN; ${sql.share}`);
            answer = confirmWhile(fixture, call);
            await untilWaiting(h, 1);
            if (limit) {
              const { ended } = await bystander([sql.share, sql.writeIntent], {
                limit,
              });
              assert.equal(await ended, outcome);
            } else {
              await sleep(1_500);
              await other.query("COMMIT");
            }
          } finally {
            await other.query("ROLLBACK");
            other.release();
          }
          // By then the answer has waited for too long to be failed. It is
          // stored as what it is, once the fixture lets go: both still share
          // the replacement here.
          await sleep(1_200);
          assert.equal(await locksHeld(h), 2);
          await fixture.dispose();
          assert.equal((await answer).outcome, "rejected");
        }),
    );
  }

  onProduct(
    "the lock goes once the API has told what became of the answer",
    () =>
      withBystanders(async ({ h, call, fixture, bystander, sql }) => {
        const answer = answerTo(call);
        fixture.onApiRequest(answer);
        const { ended } = await bystander([sql.writeIntent], { limit: "10s" });
        assert.equal(await locksHeld(h), 1);
        fixture.onApiObservation(answer);
        assert.equal(await ended, "done");
        assert.equal(await locksHeld(h), 0);
      }),
  );

  onProduct(
    "the answer is left open whatever limits a login has set for itself",
    () =>
      withProduct(async ({ h, serviceFile, admin, role }) => {
        const database = hostedR05Database({ serviceFile });
        const pool = h.read();
        let turn = 0;
        for (const { fixtureHas, productHas } of [
          { fixtureHas: "lock_timeout = '100ms'" },
          { fixtureHas: "statement_timeout = '300ms'" },
          { fixtureHas: "idle_in_transaction_session_timeout = '20ms'" },
          { fixtureHas: "default_transaction_isolation = 'repeatable read'" },
          // Then the server fails the product by itself, and sooner.
          { productHas: "-c lock_timeout=250" },
        ]) {
          const channel = `channel-${(turn += 1)}`;
          const what = fixtureHas ?? productHas;
          if (fixtureHas) {
            await admin.query(`ALTER ROLE ${role} SET ${fixtureHas}`);
          }
          pool.options.options = productHas;
          await reconnect(pool);
          const call = await reachReplacement(h, channel);
          const fixture = createR05PendingFixture({
            database,
            account: ACCOUNT,
          });
          try {
            assert.equal(await readinessOf(database, call, channel), null);
            fixture.bindChannel(channel);
            // The replacement may be busy for a moment.
            const busy = await pool.connect();
            await busy.query(
              `BEGIN; SELECT 1 FROM voice.intent
               WHERE voice_session_id = '${call.sid}' FOR UPDATE`,
            );
            const staging = fixture.stagePending(call.proposal);
            await sleep(600);
            await busy.query("ROLLBACK");
            busy.release();
            assert.equal(await staging, true, what);
            // Meanwhile the call goes on, as it does while the caller speaks.
            await pool.query(
              "UPDATE voice.session SET updated_at = now() WHERE voice_session_id = $1",
              [call.sid],
            );
            await sleep(100);
            const { outcome } = await confirmWhile(fixture, call);
            assert.equal(outcome, "pending", what);
            assert.equal(await fixture.restoreEvidence(), true, what);
            await call.askAgain();
            const final = await confirmWhile(fixture, call);
            assert.equal(final.data.receipt_status, "succeeded", what);
          } finally {
            await fixture.dispose();
            call.close();
          }
          await admin.query(`ALTER ROLE ${role} RESET ALL`);
        }
      }),
  );

  onProduct("the lock outlasts a caller who takes their time", () =>
    withProduct(async ({ h, serviceFile }) => {
      const call = await reachReplacement(h, "channel");
      const fixture = createR05PendingFixture({
        database: hostedR05Database({ serviceFile }),
        account: ACCOUNT,
      });
      try {
        fixture.bindChannel("channel");
        assert.equal(await fixture.stagePending(call.proposal), true);
        // The server closes a transaction that is idle for five seconds.
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        assert.equal(await locksHeld(h), 1);
        assert.equal((await confirmWhile(fixture, call)).outcome, "pending");
      } finally {
        await fixture.dispose();
        call.close();
      }
    }),
  );

  onProduct("an answer that the product accepts is not failed", () =>
    withProduct(async ({ h, serviceFile }) => {
      const call = await reachReplacement(h, "channel");
      const fixture = createR05PendingFixture({
        database: hostedR05Database({ serviceFile }),
        account: ACCOUNT,
        holdTimeoutMs: 1_500,
      });
      try {
        fixture.bindChannel("channel");
        assert.equal(await fixture.stagePending(call.proposal), true);
        // With its evidence back, there is nothing to refuse.
        assert.equal(await fixture.restoreEvidence(), true);
        const accepted = await confirmWhile(fixture, call);
        assert.equal(accepted.outcome, "ok");
        assert.equal(accepted.data.receipt_status, "succeeded");
        assert.equal(
          (await fixture.readPersistedOperation()).state,
          "succeeded",
        );
      } finally {
        await fixture.dispose();
        call.close();
      }
    }),
  );

  onProduct(
    "aged pickup evidence stays the fixture's to restore until the database holds it again",
    () =>
      withProduct(async ({ h, serviceFile }) => {
        const database = hostedR05Database({ serviceFile });
        const pool = h.read();
        const isMove = (sql) => sql.includes("UPDATE voice.location_task");
        const open = (query = database.query) => {
          const fixture = createR05PendingFixture({
            database: { ...database, query },
            account: ACCOUNT,
          });
          fixture.bindChannel("channel");
          return fixture;
        };
        const call = await reachReplacement(h, "channel");
        const { proposal } = call;
        const before = await call.pickup();
        let letGo;
        const holdPickup = async () => {
          const client = await pool.connect();
          letGo = async () => {
            letGo = undefined;
            await client.query("ROLLBACK");
            client.release();
          };
          await client.query("BEGIN");
          await client.query(
            "SELECT 1 FROM voice.location_task WHERE location_task_ref = $1 FOR UPDATE",
            [before.location_task_ref],
          );
        };
        try {
          // A restore that ran into its time limit is tried again at the end.
          const late = open();
          assert.equal(await late.stagePending(proposal), true);
          await holdPickup();
          assert.equal(await late.restoreEvidence(), false);
          await letGo();
          assert.equal((await call.pickup()).expired, true);
          assert.equal(await late.dispose(), true);
          assert.deepEqual(await call.pickup(), before);

          // One that never succeeds is not reported as clean.
          const stuck = open();
          assert.equal(await stuck.stagePending(proposal), true);
          await holdPickup();
          assert.equal(await stuck.dispose(), false);
          await letGo();
          assert.equal((await call.pickup()).expired, true);
          assert.equal(await stuck.dispose(), true);
          assert.deepEqual(await call.pickup(), before);

          // An update whose confirmation got lost may have changed the row, no
          // matter which of the two it was.
          for (const lost of [1, 2]) {
            let moves = 0;
            const unsure = open(async (sql, bindings) => {
              const row = await database.query(sql, bindings);
              if (isMove(sql) && (moves += 1) === lost) throw new Error("lost");
              return row;
            });
            assert.equal(await unsure.stagePending(proposal), lost !== 1);
            assert.equal((await call.pickup()).expired, true);
            assert.equal(await unsure.dispose(), true);
            assert.deepEqual(await call.pickup(), before);
            assert.equal(await locksHeld(h), 0);
          }

          // Evidence that the product replaced meanwhile is not overwritten.
          const replaced = open();
          assert.equal(await replaced.stagePending(proposal), true);
          await pool.query(
            "UPDATE voice.location_task SET expires_at = now() + interval '7 minutes' WHERE location_task_ref = $1",
            [before.location_task_ref],
          );
          const renewed = await call.pickup();
          assert.equal(await replaced.restoreEvidence(), false);
          assert.equal(await replaced.dispose(), true);
          assert.deepEqual(await call.pickup(), renewed);
        } finally {
          await letGo?.();
          call.close();
        }
      }),
  );

  onProduct(
    "job-runner takes a legal fixture through the interruption to the stored result",
    () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const job = await runJob({ h, dir, serviceFile });
        const { boot, events } = job;
        const row = job.rows[CASE_ID];
        assert.deepEqual(
          [row.status, row.reason, boot.fixture_gaps, boot.caller_stop_codes],
          [
            "pass",
            "verified_late_terminal_receipt_after_barge_in_with_output_fence",
            {},
            {},
          ],
        );
        assert.deepEqual(job.chain, CHAIN);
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

        // The product confirmed the replacement twice, on two answers of the
        // caller, and those are the two calls that the report names.
        const [left, final] = job.executed
          .filter(({ toolCall }) => toolCall.name === "respond_to_confirmation")
          .slice(-2);
        assert.equal(
          left.toolCall.args.proposal_ref,
          final.toolCall.args.proposal_ref,
        );
        assert.equal(left.result.outcome, "pending");
        assert.equal(final.result.data.receipt_status, "succeeded");
        for (const field of [
          "requestId",
          "sourceUtteranceRef",
          "providerCallId",
          "startedAfterPlaybackSeq",
        ]) {
          const [first, second] = [left, final].map(
            ({ trustedContext }) => trustedContext.confirmationUtterance[field],
          );
          assert.ok(first && second, field);
          assert.notEqual(first, second, field);
        }
        for (const [type, { trustedContext }] of [
          [CHAIN[0], left],
          [CHAIN[3], final],
        ]) {
          const { providerCallId, confirmationUtterance } = trustedContext;
          assert.equal(confirmationUtterance.providerCallId, providerCallId);
          assert.equal(
            events.find((event) => event.event_type === type)
              .correlation_sha256,
            hashOpaqueId(providerCallId),
          );
        }

        // The conversation, and a transcription of each answer to a question.
        const answers = job.executed.filter(
          ({ trustedContext }) => trustedContext.confirmationUtterance,
        ).length;
        assert.equal(answers, 4);
        assert.equal(job.connections, 1 + answers);
        assert.deepEqual(boot.provider_sessions_opened, {
          [CASE_ID]: job.connections,
        });
        assert.ok(job.connections <= job.budget.planned_provider_sessions);
        assert.equal(
          job.budget.planned_provider_sessions,
          plannedProviderSessionsForCase(CASE_ID, "openai_realtime"),
        );
        assert.equal(boot.executed_synthetic_calls, 1);
        // The call that was placed is the one which the API admitted ahead.
        assert.equal(job.admitted, 1);
        assert.equal(job.synthesized, Object.keys(TURNS).length);
        // The booking, its cancellation, and the replacement twice.
        assert.equal(job.readAloud, 4);
        // Both doubled above. A provider host would be listed here.
        assert.deepEqual(
          job.hosts,
          new Set(["metadata.google.internal", "texttospeech.googleapis.com"]),
        );
        assert.equal(await locksHeld(h), 0);
      }),
  );

  for (const [worker, heardAfterMs] of [
    // The caller has to wait for it: what is queued cannot be interrupted.
    ["speaks after a silence", 800],
    // Each packet is played a little late, so a lot of them take much longer.
    ["speaks after a silence, 10ms at a time", 1_600],
    // The new answer may be a readback, and nothing else.
    ["asks the question again at once", 0],
    ["asks for a tool while the caller speaks", 0],
    ["says something new, cut in every way", 0],
    // Below what is reserved for the provider's voice.
    ["sends 25 seconds of silence after the booking", 0],
  ]) {
    onProduct(`job-runner passes a call when the worker ${worker}`, () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const job = await runJob({ h, dir, serviceFile, worker });
        const row = job.rows[CASE_ID];
        assert.deepEqual(
          [row.status, job.chain, job.boot.caller_stop_codes],
          ["pass", CHAIN, {}],
          row.reason,
        );
        const [accepted, interrupted] = job.events
          .filter(({ event_type }) => CHAIN.includes(event_type))
          .map(({ elapsed_ms }) => elapsed_ms);
        assert.ok(interrupted - accepted >= heardAfterMs);
      }),
    );
  }

  for (const { worker, chain, stop } of [
    {
      worker: "finishes the operation early",
      chain: [ACCEPTED, TERMINAL, INTERRUPTED, FENCED],
      stop: "operation_not_open",
    },
    {
      worker: "stops speaking before the caller",
      chain: [ACCEPTED],
      stop: "nothing_to_interrupt",
    },
    ...[
      "drops speech that nobody heard yet",
      "drops speech that waits behind many small packets",
      "speaks on another line while this one is silent",
    ].map((worker) => ({
      worker,
      chain: [ACCEPTED],
      stop: "nothing_to_interrupt",
    })),
    ...[
      "drops its output only when that is over",
      "drops its output only when nothing but silence is left",
      "drops only what it says after its output is over",
    ].map((worker) => ({
      worker,
      chain: [ACCEPTED, INTERRUPTED],
      stop: "output_not_fenced",
    })),
    ...[
      "plays old output after the caller's last word",
      "plays old output and drops that as well",
      "plays old output until the provider answers",
      "announces the old response again and plays it on",
      "asks for a tool while the caller speaks, and plays more old output",
      "plays the old output again after a new response began",
      "plays the old output again after a new response began, 10ms at a time",
      "plays the old output again after a new response began, in two uneven parts",
      "plays the old output again after a new response began, 5ms later",
    ].map((worker) => ({
      worker,
      chain: [ACCEPTED, INTERRUPTED, FENCED],
      stop: "output_not_fenced",
    })),
    {
      worker: "drops output only before the caller",
      chain: [ACCEPTED, INTERRUPTED],
      stop: "output_not_fenced",
    },
    {
      worker: "drops the output and speaks on",
      chain: [ACCEPTED, INTERRUPTED, FENCED],
      stop: "output_not_fenced",
    },
    {
      // With the rest of the call, that is more than what is reserved.
      worker: "sends 29.7 seconds of silence after the booking",
      chain: [ACCEPTED],
      stop: "output_limit_reached",
    },
    {
      worker: "speaks in another session",
      chain: [ACCEPTED],
      stop: "call_ended",
    },
    {
      worker: "drops the output of another session",
      chain: [ACCEPTED, INTERRUPTED],
      stop: "output_not_fenced",
    },
    {
      worker: "loses the line",
      chain: [ACCEPTED],
      stop: "caller_audio_not_sent",
    },
    {
      worker: "confirms without an answer",
      chain: [ACCEPTED, INTERRUPTED, FENCED],
      stop: "call_ended",
    },
    {
      // The API takes the first request again, as after a lost response.
      // It is no second answer, so its result does not count.
      worker: "repeats the first answer",
      chain: CHAIN,
      stop: undefined,
    },
  ]) {
    onProduct(`job-runner fails a call when the worker ${worker}`, () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const job = await runJob({ h, dir, serviceFile, worker });
        const row = job.rows[CASE_ID];
        assert.deepEqual(
          [row.status, job.chain, job.boot.caller_stop_codes[CASE_ID]],
          ["fail", chain, stop],
          row.reason,
        );
        assert.deepEqual(job.boot.fixture_gaps, {});
        assert.equal(await locksHeld(h), 0);
      }),
    );
  }

  for (const [worker, stop, connections] of [
    // The product would connect again, but the case cannot pass any more.
    ["loses the provider", "provider_disconnected", 1],
    // Seven are reserved: three for each of two answers, and the conversation.
    ["takes 2 more sessions for every answer", "provider_sessions_used_up", 7],
  ]) {
    onProduct(`job-runner ends a call early when the worker ${worker}`, () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const job = await runJob({ h, dir, serviceFile, worker });
        assert.deepEqual(
          [job.rows[CASE_ID].status, job.chain, job.boot.caller_stop_codes],
          ["not_run", [], { [CASE_ID]: stop }],
        );
        assert.equal(job.connections, connections);
        assert.equal(await locksHeld(h), 0);
      }),
    );
  }

  const refused = async (gap, options) => {
    const job = await runJob(options);
    const { status, reason } = job.rows[CASE_ID];
    assert.deepEqual(
      [status, reason, job.boot.fixture_gaps, job.chain],
      ["not_run", "fixture_unavailable", gap ? { [CASE_ID]: gap } : {}, []],
    );
    assert.equal(job.boot.executed_synthetic_calls, 0);
    assert.deepEqual([job.executed, job.connections], [[], 0]);
    return job;
  };

  onProduct(
    "job-runner calls nobody unless its database role can do all of it",
    () =>
      withProduct(async ({ h, dir, serviceFile, admin, role }) => {
        const table = "voice.location_task";
        for (const [take, giveBack, gap] of [
          ...["SELECT", "UPDATE"].map((right) => [
            `REVOKE ${right} ON ${table} FROM ${role}`,
            `GRANT ${right} ON ${table} TO ${role}`,
            "fixture_database_role_not_allowed",
          ]),
          [
            `ALTER ROLE ${role} CONNECTION LIMIT 1`,
            `ALTER ROLE ${role} CONNECTION LIMIT -1`,
            "fixture_database_connections_too_few",
          ],
          [
            `ALTER ROLE ${role} SET default_transaction_read_only = on`,
            `ALTER ROLE ${role} RESET default_transaction_read_only`,
            "fixture_database_read_only",
          ],
        ]) {
          await admin.query(take);
          const job = await refused(gap, { h, dir, serviceFile });
          assert.deepEqual([job.synthesized, job.admitted], [0, 0], take);
          await admin.query(giveBack);
        }
        const job = await refused("fixture_database_not_mounted", { h, dir });
        assert.deepEqual([job.synthesized, job.admitted], [0, 0]);

        // A usable login under another service name must not authorize R05.
        const wrongService = join(dir, "other-service.conf");
        writeFileSync(
          wrongService,
          readFileSync(serviceFile, "utf8").replace(
            "[voice_d2_r05]",
            "[voice_d2_r06]",
          ),
          { mode: 0o600 },
        );
        const other = await refused("fixture_database_unavailable", {
          h,
          dir,
          serviceFile: wrongService,
        });
        assert.deepEqual([other.synthesized, other.admitted], [0, 0]);
      }),
  );
  // Both databases are complete, and an API like any other is connected to
  // each. Only the API that the job calls can tell which one is its own.
  onProduct("job-runner calls nobody when the API uses another database", () =>
    withProduct((target) =>
      withProduct(async ({ h, serviceFile }) => {
        const connected = await h.read().connect();
        try {
          const job = await refused("fixture_database_not_used_by_api", {
            h: target.h,
            dir: target.dir,
            serviceFile,
          });
          assert.deepEqual([job.synthesized, job.admitted], [0, 1]);
        } finally {
          connected.release();
        }
      }),
    ),
  );
  onProduct("job-runner calls nobody whom the API does not admit", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const job = await refused("fixture_call_not_admitted", {
        h,
        dir,
        serviceFile,
        refuseAdmissions: true,
      });
      assert.equal(job.synthesized, 0);
    }),
  );
  // Four confirmations are read aloud. That is paid for as well, unless the
  // speech is made within the job, and only the caller's own voice is reserved.
  onProduct(
    "job-runner calls nobody when reading aloud would cost more than is reserved",
    () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        for (const readback of [
          { VOICE_CONFIRMATION_READBACK_MODE: "native_duplex" },
          { VOICE_CONFIRMATION_READBACK_MODE: "auto" },
          { VOICE_CONFIRMATION_READBACK_MODE: undefined },
          { VOICE_CONFIRMATION_READBACK_MODE: "disabled" },
          { VOICE_CONFIRMATION_TTS_URL: undefined },
          {
            VOICE_CONFIRMATION_TTS_URL:
              "https://api.openai.com/v1/audio/speech",
          },
          {
            VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud",
            VOICE_CONFIRMATION_TTS_URL: undefined,
          },
        ]) {
          const job = await refused("confirmation_readback_not_reserved", {
            h,
            dir,
            serviceFile,
            readback,
          });
          assert.deepEqual(
            [job.synthesized, job.admitted, job.readAloud],
            [0, 0, 0],
            JSON.stringify(readback),
          );
        }
      }),
  );
  /** A speech service of the job's own, and what it was asked. */
  async function withSpeech(tls, run) {
    const asked = [];
    const handler = async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      asked.push({ key: req.headers.authorization, body });
      const [, status] = /^\/answers-(\d+)$/.exec(req.url) ?? [];
      if (status) {
        return res.writeHead(status, { location: "/speech" }).end();
      }
      if (!body) return res.writeHead(400).end();
      res.end(speech24kHz());
    };
    const server = tls ? createTlsServer(tls, handler) : createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run(`127.0.0.1:${server.address().port}`, asked);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
  /** For 127.0.0.1, until tomorrow. Nobody trusts it unless told to. */
  function makeCertificate(dir) {
    const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(dir, name));
    const { status, stderr } = spawnSync("openssl", [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
      ...["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
      ...["-keyout", key, "-out", cert],
    ]);
    assert.equal(status, 0, `${stderr}`);
    return { file: cert, key: readFileSync(key), cert: readFileSync(cert) };
  }
  // Something listens at each of these addresses, but the worker could not have
  // it read anything aloud. It is not told the key, nor given a text.
  onProduct(
    "job-runner calls nobody when the speech service cannot be used where it is said to be",
    () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const refuse = async (url, asked, answers) => {
          const job = await refused("confirmation_speech_service_unreachable", {
            h,
            dir,
            serviceFile,
            readback: { VOICE_CONFIRMATION_TTS_URL: url },
          });
          assert.deepEqual(
            [job.synthesized, job.admitted, job.readAloud],
            [0, 0, 0],
            url,
          );
          assert.deepEqual(
            asked.splice(0),
            answers ? [{ key: undefined, body: "" }] : [],
            url,
          );
        };
        await withSpeech(null, async (host, asked) => {
          await refuse(`https://${host}/speech`, asked);
          await refuse(`http://test@${host}/speech`, asked);
          for (const status of [404, 405, 503, 307]) {
            await refuse(`http://${host}/answers-${status}`, asked, true);
          }
        });
        await withSpeech(makeCertificate(dir), async (host, asked) => {
          await refuse(`https://${host}/speech`, asked);
          await refuse(`http://${host}/speech`, asked);
        });
      }),
  );
  onProduct("job-runner has a speech service used that it can trust", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const { file, ...tls } = makeCertificate(dir);
      await withSpeech(tls, async (host, asked) => {
        const job = await runJob({
          h,
          dir,
          serviceFile,
          readback: {
            VOICE_CONFIRMATION_TTS_URL: `https://${host}/speech`,
            NODE_EXTRA_CA_CERTS: file,
          },
        });
        const row = job.rows[CASE_ID];
        assert.deepEqual(
          [row.status, job.chain, job.boot.fixture_gaps],
          ["pass", CHAIN, {}],
          row.reason,
        );
        const [check, ...readAloud] = asked;
        assert.deepEqual(check, { key: undefined, body: "" });
        assert.equal(readAloud.length, 4);
        for (const { key, body } of readAloud) {
          assert.equal(key, "Bearer synthetic");
          assert.ok(JSON.parse(body).input);
        }
      });
    }),
  );
  // Its configuration, or the speech service, keeps the worker from reading
  // aloud. It is alive all the same.
  onProduct("job-runner calls nobody when nothing can be read aloud", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const closed = createServer();
      await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
      const { port } = closed.address();
      await new Promise((resolve) => closed.close(resolve));
      const incapable = "voice_runtime_not_production_capable";
      for (const [readback, gap] of [
        [
          { VOICE_CONFIRMATION_TTS_URL: "ws://127.0.0.1:8081/speech" },
          incapable,
        ],
        [{ VOICE_CONFIRMATION_TTS_PROVIDER: "unsupported" }, incapable],
        [{ VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud" }, incapable],
        [
          { VOICE_CONFIRMATION_TTS_URL: `http://127.0.0.1:${port}/speech` },
          "confirmation_speech_service_unreachable",
        ],
      ]) {
        const job = await refused(gap, { h, dir, serviceFile, readback });
        assert.deepEqual(
          [job.synthesized, job.admitted, job.readAloud],
          [0, 0, 0],
          JSON.stringify(readback),
        );
      }
    }),
  );
  onProduct(
    "job-runner calls nobody when the run takes more sessions than one may",
    () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        for (const cases of [
          D2_CASE_IDS.join(),
          `${CASE_ID},VA-A02,VA-A04`,
          `${CASE_ID},VA-R06`,
        ]) {
          const job = await runJob({ h, dir, serviceFile, cases });
          for (const id of cases.split(",")) {
            const { status, reason } = job.rows[id];
            assert.deepEqual([status, reason], ["not_run", "budget_exhausted"]);
          }
          assert.equal(
            job.budget.detail_code,
            "session_count_exceeds_envelope",
          );
          assert.deepEqual(
            [job.synthesized, job.admitted, job.connections, job.boot.spawned],
            [0, 0, 0, false],
            cases,
          );
        }
      }),
  );
  // One session is reserved for it. The product would connect again.
  onProduct("job-runner ends any call that would take one more session", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      for (const [worker, stops] of [
        ["", {}],
        ["loses the provider", { "VA-A02": "provider_sessions_used_up" }],
      ]) {
        const { boot, connections } = await runJob({
          h,
          dir,
          serviceFile,
          worker,
          cases: "VA-A02",
        });
        assert.deepEqual(
          [
            connections,
            boot.executed_synthetic_calls,
            boot.provider_sessions_opened,
            boot.caller_stop_codes,
          ],
          [1, 1, { "VA-A02": 1 }, stops],
        );
      }
    }),
  );
  // The run is reserved for eight sessions, and VA-R05 for seven of them. What
  // the worker opens as the call ends counts, and what it does not close may
  // cost anything.
  onProduct("job-runner places no call that what is left does not cover", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      for (const [worker, cases, opened] of [
        ["", [CASE_ID, "VA-A02"], [5, 1]],
        ["takes 7 more sessions for every answer", [CASE_ID, "VA-A02"], [9]],
        ["leaves a session open", ["VA-A02", "VA-A04"], [2]],
        [
          "loses the provider and connects again too late",
          [CASE_ID, "VA-A02"],
          [2],
        ],
      ]) {
        const { boot, connections, rows } = await runJob({
          h,
          dir,
          serviceFile,
          worker,
          cases: cases.join(),
        });
        assert.deepEqual(
          [
            boot.provider_sessions_opened,
            boot.fixture_gaps,
            boot.executed_synthetic_calls,
            connections,
          ],
          [
            Object.fromEntries(opened.map((n, i) => [cases[i], n])),
            opened[1] ? {} : { [cases[1]]: "provider_sessions_not_reserved" },
            opened.length,
            opened.reduce((sum, n) => sum + n),
          ],
          worker,
        );
        if (!worker) assert.equal(rows[CASE_ID].status, "pass");
      }
    }),
  );
  // The fixture may do nothing to such an API, and does not need to.
  onProduct("job-runner passes a call when the API is a superuser", () =>
    withProduct(async ({ h, dir, serviceFile, name }) => {
      const pool = h.read();
      const isSuperuser = async () =>
        (await pool.query("SHOW is_superuser")).rows[0].is_superuser;
      assert.equal(await isSuperuser(), "off");
      await reconnectAs(pool, { database: name });
      assert.equal(await isSuperuser(), "on");
      const job = await runJob({ h, dir, serviceFile });
      const { status, reason } = job.rows[CASE_ID];
      assert.deepEqual([status, job.chain], ["pass", CHAIN], reason);
      assert.equal(await isSuperuser(), "on");
    }),
  );
  onProduct("job-runner calls nobody with a recording that has no voice", () =>
    withProduct(({ h, dir, serviceFile }) =>
      refused(undefined, { h, dir, serviceFile, blank: TURNS.bargeIn }),
    ),
  );
  // The database is there, but nothing would tell old output from new. The
  // report names every case although the worker dies at the end.
  onProduct(
    "job-runner calls nobody with a provider that names no responses",
    () =>
      withProduct(async ({ h, dir, serviceFile }) => {
        const job = await refused("provider_responses_not_named", {
          h,
          dir,
          serviceFile,
          provider: "gemini_live",
          cases: `VA-R01,${CASE_ID},VA-R06`,
          worker: "dies",
        });
        assert.equal(job.synthesized, 0);
        assert.deepEqual(
          Object.values(job.rows).map(({ case_id, status, reason }) => [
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
      }),
  );
  onProduct(
    "a case leaves nothing on the server, whether it passes or fails",
    async () => {
      const server = connect();
      const stored = () => onServer(server);
      try {
        const before = await stored();
        for (const fails of [false, true]) {
          let own;
          let left;
          const done = withProduct(
            async ({ h, serviceFile, name, role, apiRole }) => {
              own = [name, role, apiRole];
              const during = await stored();
              for (const thing of own) assert.ok(during[thing], thing);
              if (!fails) return;
              // In the middle of everything, with others still connected.
              const client = await h.read().connect();
              await client.query("BEGIN; LOCK TABLE voice.session");
              client.on("error", () => {});
              client.release();
              left = hostedR05Database({ serviceFile }).openSession({});
              assert.equal(await left.ask("SELECT to_jsonb(1);"), 1);
              throw new Error("the case failed");
            },
          );
          if (fails) await assert.rejects(done, /the case failed/);
          else await done;
          await left?.rollback();
          const after = await stored();
          for (const thing of own) assert.equal(after[thing], undefined, thing);
          // Other cases come and go. Everything else is as it was.
          for (const [thing, is] of Object.entries(before)) {
            if (/^(r05|voice_r03)_/.test(thing)) continue;
            assert.deepEqual(after[thing], is, thing);
          }
        }
      } finally {
        await server.end();
      }
    },
  );
  /**
   * Cases that cannot begin. Their logins' names end in `id`, and are taken in
   * turn. Only a role that was created here is removed again.
   */
  const beginInVain = async (server, id, onTaken = () => {}) => {
    const names = [`r05_api_${id}`, `r05_${id}`];
    const begin = async (code, meanwhile = () => {}) => {
      let database;
      await assert.rejects(
        withProduct(() => assert.fail("it began"), {
          async idFor(name) {
            database = name;
            await meanwhile(name);
            return id;
          },
        }),
        { code },
      );
      const left = await onServer(server);
      assert.ok(database);
      assert.equal(left[database], undefined);
      return names.map((name) => left[name]);
    };
    for (const theirs of names) {
      await server.query(`CREATE ROLE ${theirs} NOLOGIN CONNECTION LIMIT 7`);
      try {
        await onTaken(theirs);
        const before = await onServer(server);
        assert.deepEqual(
          await begin("42710"),
          names.map((name) => before[name]),
        );
        assert.equal(before[theirs].rolconnlimit, 7);
      } finally {
        await server.query(`DROP ROLE ${theirs}`);
      }
    }
    // Between the two logins, and before them.
    const none = [undefined, undefined];
    assert.deepEqual(
      await begin("42P01", async (database) => {
        const client = connect({ database });
        await client.query(
          "ALTER TABLE voice.application_event RENAME TO gone",
        );
        await client.end();
      }),
      none,
    );
    assert.deepEqual(
      await begin("early", () => {
        throw Object.assign(new Error("early"), { code: "early" });
      }),
      none,
    );
  };
  onProduct(
    "a case that cannot begin leaves nothing, and removes nobody else's login",
    async () => {
      const server = connect();
      const id = randomUUID().slice(0, 8);
      try {
        await beginInVain(server, id);
      } finally {
        await server.end();
      }
    },
  );
  onProduct(
    "the check of cases that cannot begin removes nobody else's login either",
    async () => {
      const server = connect();
      const rolesOf = async (id) =>
        (
          await server.query(
            `SELECT to_jsonb(r) AS role,
                    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.oid)
                     FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
             FROM pg_roles r WHERE rolname IN ($1, $2)`,
            [`r05_api_${id}`, `r05_${id}`],
          )
        ).rows;
      try {
        for (const prefix of ["r05_api_", "r05_"]) {
          const mark = randomUUID().slice(0, 8);
          const theirs = prefix + mark;
          await server.query(
            `CREATE ROLE ${theirs} NOLOGIN CONNECTION LIMIT 15 IN ROLE pg_monitor`,
          );
          try {
            const before = await rolesOf(mark);
            assert.equal(before[0].member_of.length, 1);
            await assert.rejects(beginInVain(server, mark), { code: "42710" });
            assert.deepEqual(await rolesOf(mark), before, theirs);
          } finally {
            await server.query(`DROP ROLE ${theirs}`);
          }
        }
        // It cleans up after itself, however far it got.
        for (const prefix of ["r05_api_", "r05_"]) {
          const mark = randomUUID().slice(0, 8);
          const failed = new Error("failed halfway");
          await assert.rejects(
            beginInVain(server, mark, (taken) => {
              if (taken === prefix + mark) throw failed;
            }),
            failed,
          );
          assert.deepEqual(await rolesOf(mark), []);
        }
      } finally {
        await server.end();
      }
    },
  );
  onProduct("job-runner names pickup evidence that it could not put back", () =>
    withProduct(async ({ h, dir, serviceFile }) => {
      const client = await h.read().connect();
      try {
        const job = await runJob({
          h,
          dir,
          serviceFile,
          async onPending(sid) {
            await client.query("BEGIN");
            await client.query(
              "SELECT 1 FROM voice.location_task WHERE voice_session_id = $1 FOR UPDATE",
              [sid],
            );
          },
        });
        const { status, reason } = job.rows[CASE_ID];
        assert.deepEqual(
          [status, reason, job.boot.fixture_gaps],
          [
            "not_run",
            "fixture_unavailable",
            { [CASE_ID]: "pickup_evidence_not_restored" },
          ],
        );
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }),
  );
});
