import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { driveCall } from "./drive-call.mjs";
import { exampleBooking } from "./drive-call.test.mjs";
import { fixture } from "../provider/native-booking-tools.test.mjs";
import {
  consumeNativeProof,
  createOfflineNativeBookingStage,
} from "./native-booking-bridge.mjs";
const require = createRequire(import.meta.url);
const root = "../../../../apps/voice-media-worker/src/providers/native-voice/";
const projection = require(root + "native-provider-observation.ts");
const transport = require(root + "hosted-native-websocket.ts");
const { buildMainDialogueSystemInstructions: buildInstructions } = require(
  root + "current-time-context.ts",
);
const blocked = { status: "blocked", reason: "live_not_authorized" };
const profile = "D2_sip_audio_live_provider",
  runId = "offline",
  caseId = "VA-B01";
const B = (name, fn) => test("observed B01 " + name, fn);
let pins;
async function setup(t, options = {}) {
  pins ??= (await fixture("confirm", true, "bridge")).approved;
  const approvedScope = {
    ...pins,
    profile,
    caseId,
    liveAuthorized: false,
    ...options.approved,
  };
  const candidateSha = pins.candidateSha;
  const db = exampleBooking();
  db.run.runId = "db-run";
  const state = { db, closes: 0, reads: 0 };
  const resources = new Map([
    ["api_db", { database: db.run.database, dbRunId: db.run.runId }],
    ["worker", { native: { runId, candidateSha, offline: true } }],
    ["asterisk", {}],
  ]);
  options.resources?.(resources);
  const stage = createOfflineNativeBookingStage({
    projection,
    transport,
    buildInstructions,
    observeResources: () => ({}),
    async openDialog({ wrap, beforeAnswer }) {
      const input = await fixture("confirm", true, "bridge", {
        wrap: options.ignoreObserver ? (f) => f : wrap,
        omitOutput: options.omitOutput,
        names: options.names,
        async beforeAnswer(ack) {
          db.recording.events[0].channel.protocol_id = "sip";
          const args = {
            channel: "channel",
            armed: db.armed,
            recording: db.recording,
            run: db.run,
            fixture: { providerAccountId: "account", brandId: "brand" },
            store: db.store,
            callId: "sip",
            ack,
          };
          options.before?.(args);
          await beforeAnswer(args);
        },
      });
      db.confirm();
      Object.assign(db.answer.utterance, input.judgment);
      const { api, exchanges, judgePromptSha256, armed, judgment } = input;
      const id = {
        runId,
        candidateSha,
        dbCallId: "call",
        session: "session",
        confirmation: "id",
        sequence: 3,
        generation: 4,
        callId: "sip",
      };
      Object.assign(state, { id, api, exchanges, judgment, armed });
      options.after?.(state);
      const read = db.store.readSlot;
      db.store.readSlot = async (...args) => {
        const value = await read(...args);
        return options.slot?.(++state.reads, value) ?? value;
      };
      return {
        identity: () => id,
        answer: db.answer,
        observeReadback: () => ({ judgePromptSha256, armed, judgment }),
        observeApi: () => ({ api, exchanges }),
        close: () => {
          state.closes++;
        },
      };
    },
  })({ profile, runId, candidateSha, approvedScope });
  const call = await stage.acquireResource({ resources });
  t.after(() => stage.releaseResource(call));
  resources.set("provider", call);
  return Object.assign(state, {
    stage,
    call,
    resources,
    approvedScope,
    drive: (order, extras = {}) =>
      driveCall({
        step: {
          order,
          id: order === 2 ? "booking_happy_path" : "dispatch_readback",
        },
        profile,
        runId,
        candidateSha,
        resources,
        signal: new AbortController().signal,
        ...extras,
      }),
  });
}
B(
  "real wrapped main and decision sockets through the original two steps",
  async (t) => {
    const s = await setup(t);
    assert.equal(
      s.exchanges.filter((e) => e.name === "prepare_booking").length,
      1,
    );
    await assert.rejects(s.drive(3), /booking_stage_order/u);
    assert.deepEqual(await s.drive(2), blocked);
    assert.deepEqual(s.call.diagnostic(), {
      phase: "recording_verified",
      liveAuthorized: false,
    });
    assert.deepEqual(await s.drive(3), blocked);
    assert.equal(s.call.diagnostic().phase, "dispatch_verified");
    await assert.rejects(s.drive(3), /booking_stage_order/u);
    await Promise.all([s.call.close(), s.stage.releaseResource(s.call)]);
    assert.equal(s.closes, 1);
  },
);
B(
  "two connection hashes alone or an injected summary cannot unlock C04",
  async () => {
    for (const alternative of [
      undefined,
      {
        kind: "native_booking_observer_summary",
        liveAuthorized: false,
        calls: [],
      },
    ]) {
      const db = exampleBooking();
      await db.present();
      db.confirm();
      for (const e of db.tools.events.slice(-2)) e.sessionIdHash = "second";
      await assert.rejects(
        db.readback.booking(db.answer, alternative),
        alternative ? /unverified_native_observer/u : /unconfirmed_booking/u,
      );
    }
  },
);
B(
  "beforeAnswer detects replacement of a completed pair while the read is pending",
  async () => {
    const db = exampleBooking();
    const capture = db.store.capturePresentation;
    db.store.capturePresentation = async (...args) => {
      const p = await capture(...args);
      for (const e of db.tools.events.slice(0, 2))
        e.toolCallIdHash = "replacement";
      return p;
    };
    await assert.rejects(db.present(), /changed_presentation/u);
  },
);
B("beforeAnswer detects a new judge pair during SQL", async () => {
  const db = exampleBooking();
  const read = db.store.effects;
  db.store.effects = async (...args) => {
    const result = await read(...args);
    db.tools.events.push(
      ...db.tools.events
        .slice(-2)
        .map((e) => ({ ...e, sessionIdHash: "foreign" })),
    );
    return result;
  };
  await assert.rejects(db.present(), /changed_presentation/u);
});
B(
  "beforeAnswer and no-proof booking enforce single prepare_booking order",
  async () => {
    for (const [sequence, stage, expected] of [
      [
        ["prepare_booking", "prepare_booking", "present_confirmation"],
        "present",
        /invalid_booking_sequence/u,
      ],
      [
        [
          "resolve_location",
          "prepare_booking",
          "resolve_location",
          "present_confirmation",
        ],
        "present",
        /invalid_booking_sequence/u,
      ],
      [
        [
          "resolve_location",
          "prepare_booking",
          "prepare_booking",
          "present_confirmation",
        ],
        "booking",
        /unconfirmed_booking/u,
      ],
      [
        [
          "resolve_location",
          "prepare_booking",
          "prepare_booking",
          "prepare_booking",
          "prepare_booking",
          "present_confirmation",
        ],
        "booking",
        /unconfirmed_booking/u,
      ],
      [
        ["resolve_location", "prepare_booking", "present_confirmation"],
        "pass",
        null,
      ],
    ]) {
      const db = exampleBooking();
      db.tools.events.length = 0;
      sequence.forEach((toolName, i) => {
        const shared = {
          atMs: i * 2,
          sessionIdHash: "connection",
          toolCallIdHash: String(i),
        };
        db.tools.events.push(
          { ...shared, kind: "tool_call", toolName },
          { ...shared, kind: "tool_output" },
        );
      });
      if (stage === "present") {
        await assert.rejects(db.present(), expected);
      } else {
        await db.present();
        db.confirm();
        if (stage === "booking") {
          await assert.rejects(db.readback.booking(db.answer), expected);
        } else {
          const result = await db.readback.booking(db.answer);
          assert.equal(result.status, "passed");
        }
      }
    }
  },
);
B("step two rejects multiple API-backed prepare_booking calls", async (t) => {
  for (const [count, names] of [
    [
      2,
      [
        "resolve_location",
        "prepare_booking",
        "prepare_booking",
        "present_confirmation",
      ],
    ],
    [
      3,
      [
        "resolve_location",
        "prepare_booking",
        "prepare_booking",
        "prepare_booking",
        "present_confirmation",
      ],
    ],
  ]) {
    const s = await setup(t, { names });
    assert.equal(
      s.exchanges.filter((e) => e.name === "prepare_booking").length,
      count,
    );
    await assert.rejects(s.drive(2), /unbound_api/u);
    await assert.rejects(s.drive(3), /booking_stage_order/u);
  }
});
for (const [title, options, error] of [
  [
    "foreign initial SIP binding",
    { after: (s) => (s.id.callId = "foreign") },
    /unbound_dialog/u,
  ],
  [
    "foreign initial SQL binding",
    { after: (s) => (s.id.dbCallId = "foreign") },
    /unbound_dialog/u,
  ],
  [
    "another approved profile",
    { approved: { liveAuthorized: true } },
    /invalid_offline_scope/u,
  ],
  [
    "another candidate",
    { approved: { candidateSha: "c".repeat(40) } },
    /invalid_offline_scope/u,
  ],
  [
    "unsupported model family",
    { approved: { provider: "openai_realtime" } },
    /invalid_offline_scope/u,
  ],
  [
    "different prompt",
    { approved: { promptSha256: "c".repeat(64) } },
    /unbound_dialog/u,
  ],
  [
    "worker from another run",
    { resources: (r) => (r.get("worker").native.runId = "other") },
    /foreign_worker/u,
  ],
  [
    "unverified worker",
    { resources: (r) => (r.get("worker").native = true) },
    /foreign_worker/u,
  ],
  [
    "worker with a different candidate",
    {
      resources: (r) => (r.get("worker").native.candidateSha = "f".repeat(40)),
    },
    /foreign_worker/u,
  ],
  [
    "another database",
    { resources: (r) => (r.get("api_db").database = {}) },
    /foreign_database/u,
  ],
  [
    "another database run",
    { resources: (r) => (r.get("api_db").dbRunId = "other") },
    /foreign_database/u,
  ],
  [
    "missing audio recording",
    { before: (x) => (x.recording = undefined) },
    /unbound_pbx_consent/u,
  ],
]) {
  B(
    "rejects " + title + " at acquisition",
    async (t) => await assert.rejects(setup(t, options), error),
  );
}
for (const [title, options, expected] of [
  [
    "ACK after judge",
    { after: (s) => s.exchanges.push(...s.exchanges.splice(-2, 1)) },
    /unbound_ack/u,
  ],
  [
    "ACK from another API request",
    { after: (s) => (s.exchanges.at(-2).requestIdHash = "c".repeat(64)) },
    /unbound_ack/u,
  ],
  [
    "stale judgment input epoch",
    { after: (s) => (s.exchanges.at(-1).context.inputEpoch = 0) },
    /unbound_epoch/u,
  ],
  ["unwrapped sockets", { ignoreObserver: true }, /observation|connections/u],
  ["missing judge wire response", { omitOutput: true }, /unmatched_execution/u],
  [
    "wrong API candidate",
    { after: (s) => (s.api.sha.last_observed_api_sha = "c".repeat(40)) },
    /api_origin/u,
  ],
  [
    "mixed API admission",
    { after: (s) => s.api.admissions.push(s.api.admissions[0]) },
    /api_origin/u,
  ],
  [
    "foreign answer",
    { after: (s) => (s.db.answer.utterance.providerItemId = "other") },
    /unbound_utterance/u,
  ],
  [
    "foreign utterance requestId",
    { after: (s) => (s.db.answer.utterance.requestId = "other") },
    /unbound_utterance/u,
  ],
  [
    "foreign utterance providerCallId",
    { after: (s) => (s.db.answer.utterance.providerCallId = "other") },
    /unbound_utterance/u,
  ],
  [
    "foreign utterance providerResponseId",
    { after: (s) => (s.db.answer.utterance.providerResponseId = "other") },
    /unbound_utterance/u,
  ],
  [
    "foreign native connections arriving during recording",
    {
      after: (s) => {
        const read = s.db.store.readSettlement;
        let fired = false;
        s.db.store.readSettlement = async (...args) => {
          if (!fired) {
            fired = true;
            await fixture("confirm", true, "bridge");
          }
          return read(...args);
        };
      },
    },
    /changed_evidence/u,
  ],
  [
    "different playback ACK",
    { after: (s) => (s.armed.ack.requestIdHash = "c".repeat(64)) },
    /unbound_playback|readback/u,
  ],
  [
    "another API response",
    { after: (s) => (s.exchanges[0].data.data.location_ref = "elsewhere") },
    /api_result/u,
  ],
  [
    "non-prepare_booking needs_input or API-backed needs_input",
    {
      after: (s) => {
        s.exchanges[0].data.outcome = "needs_input";
        s.api.executions[0].outcome = "needs_input";
      },
    },
    /api_result|unbound_native_tools/u,
  ],
  [
    "SIP channel from another dialog",
    { before: (x) => (x.recording.events[0].channel.protocol_id = "other") },
    /unbound_native_booking/u,
  ],
  [
    "other order at observer read",
    { slot: (n, v) => (n === 1 ? { ...v, order_id: "other" } : v) },
    /unbound_playback/u,
  ],
  [
    "missing order at observer read",
    { slot: (n, v) => (n === 1 ? { ...v, order_id: null } : v) },
    /unbound_decision/u,
  ],
  [
    "another order at C04 read",
    { slot: (n, v) => (n === 2 ? { ...v, order_id: "other" } : v) },
    /changed_booking/u,
  ],
  [
    "different order during recording",
    {
      after: (s) =>
        (s.db.store.readSettlement = async () => {
          s.db.slot.order_id = "other";
          return s.db.settlement;
        }),
    },
    /changed_booking/u,
  ],
  [
    "answer and order replaced together",
    {
      after: (s) =>
        (s.db.store.readSettlement = async () => {
          s.db.answer.orderId = s.db.slot.order_id = "other";
          return s.db.settlement;
        }),
    },
    /changed_booking/u,
  ],
  [
    "missing recording finalization",
    { after: (s) => (s.db.settlement.report.recording = "failed") },
    /work_failed/u,
  ],
]) {
  B("step two rejects " + title, async (t) => {
    const s = await setup(t, options);
    await assert.rejects(s.drive(2), expected);
    await assert.rejects(s.drive(3), /booking_stage_order/u);
  });
}
for (const [title, change, expected] of [
  ["order", (s) => (s.db.slot.order_id = "other"), /changed_booking/u],
  ["request", (s) => s.exchanges.push(s.exchanges[0]), /changed_evidence/u],
  ["identity", (s) => (s.id.session = "other"), /changed_evidence/u],
  ["playback", (s) => (s.armed.sequence = 77), /changed_evidence/u],
  ["API database", (s) => s.resources.set("api_db", {}), /changed_scope/u],
  ["switch", (s) => s.resources.set("asterisk", {}), /changed_scope/u],
  [
    "worker",
    (s) => s.resources.set("worker", { native: true }),
    /changed_scope/u,
  ],
  [
    "native handle",
    (s) =>
      (s.resources.get("worker").native = {
        ...s.resources.get("worker").native,
      }),
    /changed_scope/u,
  ],
  [
    "native worker candidate",
    (s) => (s.resources.get("worker").native.candidateSha = "d".repeat(40)),
    /changed_scope/u,
  ],
  [
    "database handle",
    (s) => (s.resources.get("api_db").database = {}),
    /changed_scope/u,
  ],
  [
    "route during offer",
    (s) =>
      (s.db.store.offered = async () => {
        s.db.slot.route_matches = false;
        return s.db.offered;
      }),
    /changed_booking/u,
  ],
  [
    "job during offer",
    (s) =>
      (s.db.store.offered = async () => {
        s.db.slot.job_id = "other";
        return s.db.offered;
      }),
    /dispatch_mismatch|changed_booking/u,
  ],
  [
    "job only after offer",
    (s) => {
      const read = s.db.store.readSlot;
      s.db.store.offered = async () => {
        s.db.store.readSlot = async (...args) => ({
          ...(await read(...args)),
          job_id: "other",
        });
        return s.db.offered;
      };
    },
    /changed_booking/u,
  ],
  [
    "work only after offer",
    (s) =>
      (s.db.store.offered = async () => {
        s.db.slot.work_status = "leased";
        return s.db.offered;
      }),
    /changed_booking/u,
  ],
  [
    "order during offer",
    (s) =>
      (s.db.store.offered = async () => {
        s.db.slot.order_id = "other";
        return s.db.offered;
      }),
    /changed_booking/u,
  ],
  [
    "receipt",
    (s) => (s.db.offered.receipt_sha256 = "f".repeat(64)),
    /dispatch_mismatch/u,
  ],
  [
    "work",
    (s) => (s.db.offered.work_sha256 = "f".repeat(64)),
    /dispatch_mismatch/u,
  ],
  [
    "recording",
    (s) => (s.db.settlement.evidenceRef = "other"),
    /lost_recording/u,
  ],
  [
    "late abort",
    (s) =>
      (s.db.store.offered = async () => {
        s.abort.abort();
        return s.db.offered;
      }),
    /aborted/u,
  ],
  [
    "close during offer",
    (s) =>
      (s.db.store.offered = async () => {
        await s.call.close();
        return s.db.offered;
      }),
    /booking_stage_order/u,
  ],
  [
    "approved scope",
    (s) => (s.approvedScope.promptSha256 = "d".repeat(64)),
    /changed_scope/u,
  ],
  [
    "native connections from another call",
    () => fixture("confirm", true, "bridge"),
    /changed_evidence/u,
  ],
]) {
  B("step three rejects changed " + title, async (t) => {
    const s = await setup(t);
    assert.deepEqual(await s.drive(2), blocked);
    s.abort = new AbortController();
    await change(s);
    await assert.rejects(s.drive(3, { signal: s.abort.signal }), expected);
    assert.notEqual(s.call.diagnostic().phase, "dispatch_verified");
    await assert.rejects(s.drive(3), /booking_stage_order|changed_scope/u);
  });
}
B("step two timeout leaves booking unverified and cleans up", async (t) => {
  const s = await setup(t);
  s.db.settlement.report.recording = "pending";
  await assert.rejects(
    s.drive(2, { signal: AbortSignal.timeout(80) }),
    (err) => err?.name === "TimeoutError" || err?.name === "AbortError",
  );
  assert.notEqual(s.call.diagnostic().phase, "recording_verified");
  await assert.rejects(s.drive(3), /booking_stage_order/u);
  await s.stage.releaseResource(s.call);
  assert.equal(s.closes, 1);
});
B(
  "acquisition failure after openDialog still disposes and closes capture",
  async (t) => {
    let ref;
    await assert.rejects(
      setup(t, {
        after: (st) => {
          ref = st;
          st.id.callId = "foreign";
        },
      }),
      /unbound_dialog/u,
    );
    assert.equal(ref.closes, 1);
  },
);
B(
  "forged proof and post-failure retry cannot unlock a second booking",
  async (t) => {
    assert.throws(
      () => consumeNativeProof({}, { events: [], failures: [] }, {}, {}, {}),
      /unverified_native_observer/u,
    );
    const s = await setup(t);
    s.db.settlement.report.recording = "failed";
    await assert.rejects(s.drive(2), /work_failed/u);
    assert.notEqual(s.call.diagnostic().phase, "recording_verified");
    await assert.rejects(s.drive(2), /booking_stage_order/u);
  },
);
B("cross-run, aborted and duplicate steps cannot publish", async (t) => {
  const s = await setup(t);
  await assert.rejects(
    s.drive(2, { candidateSha: "e".repeat(40) }),
    /cross_run/u,
  );
  await assert.rejects(s.drive(2, { signal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  const booking = s.drive(2);
  await assert.rejects(s.drive(2), /booking_stage_order/u);
  await assert.rejects(s.drive(3), /booking_stage_order/u);
  assert.deepEqual(await booking, blocked);
  const offer = s.drive(3);
  await assert.rejects(s.drive(3), /booking_stage_order/u);
  assert.deepEqual(await offer, blocked);
});

B("cannot claim SIP participation with an offline provider", async (t) => {
  const s = await setup(t);
  await assert.rejects(
    s.drive(2, { step: { order: 1, id: "sip_basic" } }),
    /live_not_authorized/u,
  );
});
