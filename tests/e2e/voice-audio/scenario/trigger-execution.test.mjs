import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import {
  PACKET_BYTES,
  TIMEOUT_VARIANT,
  TRIGGER_ROWS,
  loadTriggers,
  sha256,
  triggerText,
} from "./audio-triggers.mjs";
import { createCallSource } from "./call-source.mjs";
import { formalReply } from "./formal-wire.mjs";
import {
  standInAudio,
  standInGrant,
  toneWav,
} from "./trigger-audio/stand-ins.mjs";
import {
  EXTERNAL_OBSERVATIONS,
  HANGUP_BASES,
  auditOutcome,
  countPlays,
  createTriggerRun,
  executeTriggers,
} from "./trigger-execution.mjs";
import { createUaCaller } from "./ua-caller.mjs";
import { detectForbiddenInjections } from "./verification.mjs";

// Offline only. The clock, UA, PBX, provider, database and API replies are
// stand-ins. createCallSource, the timeline and the API's response serializer are
// the real ones. Most clips are tones, except under "The published recordings".
// Nothing here proves a call.

const CALL = "trigger-call@127.0.0.1";
const CARRIER = "1766480000.1";
const SESSION = "voice-session-1";
const START = Date.parse("2026-12-27T00:00:00Z");
const API = "https://api.test/api/callcenter/voice";
const hashId = (domain, value) => `${domain}#${value}`;
const settle = () => new Promise(setImmediate);

function testClock() {
  let now = 0;
  const alarms = new Set();
  return {
    now: () => now,
    at(deadline, wake) {
      const alarm = { deadline, wake };
      alarms.add(alarm);
      return () => alarms.delete(alarm);
    },
    pending: () => alarms.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const [due] = [...alarms]
          .filter(({ deadline }) => deadline <= target)
          .sort((a, b) => a.deadline - b.deadline);
        if (!due) break;
        alarms.delete(due);
        now = Math.max(now, due.deadline);
        due.wake();
      }
      now = target;
    },
  };
}

let library;
/** The plan of one row, all of whose roles can be spoken. */
async function planOf(t, id) {
  if (TRIGGER_ROWS[id].roles.some(({ source }) => source.kind === "granted"))
    return (await loadTriggers(standInGrant(t, id))).prepare(id, {
      transportOnly: true,
    });
  library ??= loadTriggers({
    // Kept for the whole file, so it is removed with the process.
    audioRoot: standInAudio({ after: (done) => process.on("exit", done) }),
    env: {},
  });
  return (await library).prepare(id, { transportOnly: true });
}

/** One call, driven by what its feeds observe. */
async function harness(t, id, options = {}) {
  const clock = testClock();
  const controller = new AbortController();
  const ua = { dialed: 0, played: [], hangups: 0 };
  const plan = options.plan ?? (await planOf(t, id));
  const { caller } = options; // Of observedUa, when the commands matter too.
  const line = createCallSource({
    caseId: plan.reference_case_id,
    callId: CALL,
    hashId,
    clock,
    wallNow: () => START + clock.now(),
    ua: {
      dial: (...input) => {
        ua.dialed++;
        caller?.dial(...input);
      },
      play: (media) => {
        ua.played.push(media.transcoded_sha256);
        caller?.play(media);
      },
      hangup: () => {
        ua.hangups++;
        caller?.hangup();
      },
    },
    selectTurn: ({ audio }) => ({ turnId: audio.asks ?? null }),
    readReceipt: async ({ operationRef }) => ({
      operationRef,
      receiptId: `receipt-of-${operationRef}`,
    }),
    handoff: { queueId: "queue-1", ringTimeoutMs: 20_000 },
    ...options.source,
  });
  let harnessSees;
  let feed;
  const observations = {
    provides: options.provides ?? [...EXTERNAL_OBSERVATIONS],
    subscribe(callbacks) {
      harnessSees = callbacks;
      return () => (harnessSees = undefined);
    },
  };
  const run = createTriggerRun({
    plan,
    callIdHash: line.callIdHash,
    source: {
      ...line.source,
      subscribe(callbacks) {
        feed = callbacks;
        return line.source.subscribe(callbacks);
      },
      currentPlayback(id) {
        const audio = line.source.currentPlayback(id);
        return audio?.proposalIdHash ? { ...audio, ...options.alters } : audio;
      },
    },
    send: line.send,
    clock,
    timeoutMs: 10_000,
    signal: controller.signal,
    observations,
    hangupBasis: HANGUP_BASES.COMMITTED,
    hashId,
    ...options.run,
  });
  caller?.exited.then(() =>
    line.observeUa({ type: "closed", atMs: clock.now() }),
  );

  let reply;
  const voiceApi = line.observeFetch(async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  let wires = 0;
  let spoken = 0;
  const h = {
    ...run,
    line,
    ua,
    clock,
    controller,
    plan,
    roles: () => run.commands().map(({ role }) => role),
    step: (ms = 10) => clock.advance(ms),
    uaFrame: (type, fields = {}) =>
      line.observeUa({ type, atMs: clock.now(), ...fields }),
    ari: (type, fields) =>
      line.observeAri(
        JSON.stringify({ type, application: "voice", ...fields }),
      ),
    sees: (type, fields = {}) =>
      harnessSees?.event({
        type,
        callIdHash: line.callIdHash,
        atMs: clock.now(),
        ...fields,
      }),
    broken: () => harnessSees?.error(),
    /** An event as the source would pass it on, whatever call it is of. */
    passes: (event) => feed.event({ atMs: clock.now(), ...event }),
    async api(path, body, data, status = 201) {
      reply = data instanceof Error ? data : formalReply(data, status);
      await voiceApi(`${API}/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      }).catch((error) => assert.equal(error, reply));
      await settle();
    },
    async tool(name, args, data, { outcome = "ok", status, lost } = {}) {
      const wireId = `wire-${++wires}`;
      line.observeProvider({
        event_type: "arguments_complete",
        provider: "openai",
        connection_sha256: "provider-connection",
        call_id_sha256: createHash("sha256").update(wireId).digest("hex"),
        tool_name: name,
      });
      h.step();
      await h.api(
        `sessions/${SESSION}/tool-executions`,
        {
          toolCall: { name, args },
          trustedContext: {
            voiceSessionId: SESSION,
            providerCallId: wireId,
            providerConnectionGeneration: 1,
          },
        },
        lost ? new Error("timeout") : { tool: name, outcome, data },
        status,
      );
    },
    /** The caller hears the assistant. `asks` is what a judge makes of it. */
    async heard(asks, { ms = 800, during } = {}) {
      const id = ++spoken;
      h.step();
      h.uaFrame("speech_started", { id });
      await settle();
      h.step(ms);
      await during?.();
      h.uaFrame("speech_ended", { id, audio: { sha256: `heard-${id}`, asks } });
      await settle();
    },
    /** `greeting` runs just before the session is ready. */
    async session(greeting) {
      h.uaFrame("calling", { callId: CALL });
      const channel = { id: CARRIER, name: "PJSIP/trunk-1" };
      h.ari("StasisStart", { channel: { ...channel, protocol_id: CALL } });
      h.step();
      h.uaFrame("answered", { status: 200 });
      h.ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge-1" } });
      h.step();
      h.uaFrame("rtp", { direction: "ua_to_pbx_rtp" });
      await h.api(
        "pbx/admissions",
        { providerCallId: CARRIER },
        { sessionId: SESSION },
      );
      assert.deepEqual(ua.played, [], "nothing is said before session_ready");
      await greeting?.();
      line.observeProvider({
        event_type: "provider_connected",
        provider: "openai",
        connection_sha256: "provider-connection",
      });
      await settle();
    },
    prepared: (ref, effect = "create_booking") =>
      h.tool(
        "prepare_booking",
        {},
        { proposal_ref: ref, operation_ref: `op-${ref}`, effect },
      ),
    presented: (ref, { ttlMs = 60_000, version = 1 } = {}) =>
      h.tool(
        "present_confirmation",
        { proposal_ref: ref },
        {
          confirmation_id: `confirmation-${ref}`,
          readback_playback_id: `readback-${ref}${version > 1 ? `-${version}` : ""}`,
          proposal_ref: ref,
          proposal_version: version,
          expires_at: new Date(START + clock.now() + ttlMs).toISOString(),
        },
      ),
    armed: (ref, playbackGeneration = 1) =>
      h.api(
        `sessions/${SESSION}/confirmations/confirmation-${ref}/readback-completed`,
        {},
        { armed: true, playbackGeneration },
      ),
    async readback(ref, { generation = 1, effect, ...more } = {}) {
      await h.prepared(ref, effect);
      await h.presented(ref, more);
      await h.heard(undefined, { ms: 3000 });
      await h.armed(ref, generation);
    },
    confirms: (ref, data = {}, more) =>
      h.tool(
        "respond_to_confirmation",
        { proposal_ref: ref, decision: "confirm" },
        { operation_ref: `op-${ref}`, receipt_status: "succeeded", ...data },
        more,
      ),
    asksWhatBecame: (ref, status = "succeeded") =>
      h.tool(
        "get_operation_status",
        { operation_ref: `op-${ref}` },
        { operation_ref: `op-${ref}`, status },
      ),
    claimed: () =>
      h.api(
        `sessions/${SESSION}/pbx-handoff-reservation`,
        {},
        {
          reservation: {
            handoffId: "handoff-1",
            agentId: "agent-1",
            expectedBridgeAttempt: 1,
            leaseEpoch: 1,
          },
        },
      ),
    async callsAgent() {
      await h.tool("request_handoff", {}, { handoff_ref: "handoff-1" });
      await h.claimed();
    },
    async ends(ms = 10_000) {
      h.step(ms);
      const result = await Promise.race([run.done, settle().then(settle)]);
      assert.ok(result, "the run has not ended");
      assert.equal(clock.pending(), 0, "an alarm was left behind");
      assert.equal(harnessSees, undefined, "a subscription was left behind");
      assert.deepEqual(
        detectForbiddenInjections({ commands: result.commands }).violations,
        [],
      );
      assert.equal(result.formal_status, "not_run");
      assert.ok(result.probes.every(({ status }) => status === "not_run"));
      return result;
    },
  };
  return h;
}

const TRANSACTION = {
  receipt: "901",
  confirmation: "901",
  audit: "901",
  startedAtMs: 500,
  orderCreatedAtMs: 502,
};
/** The pinned row of one booking, as faults/isolated/database.ts returns it. */
const rowOf = (ref, changes) => ({
  sessionId: SESSION,
  proposalRef: ref,
  operationRef: `op-${ref}`,
  confirmationId: `confirmation-${ref}`,
  confirmationState: "consumed",
  playbackId: `readback-${ref}`,
  playbackGeneration: 1,
  receiptId: `receipt-of-op-${ref}`,
  receiptStatus: "succeeded",
  orderId: `order-${ref}`,
  carrierLegId: "leg-1",
  // An ordinary hangup keeps the session.
  dialogState: "admitted",
  mediaState: "connecting",
  transaction: TRANSACTION,
  ...changes,
});
const spokenRoles = ({ commands }) =>
  commands.map(({ type, role }) => role ?? type);

/** R09 until the caller has said yes. */
async function saidYes(t, id = "VA-R09", options) {
  const h = await harness(t, id, options);
  await h.session();
  assert.equal(h.ua.played.length, 1);
  await h.readback("p1");
  assert.equal(h.ua.played.length, 2);
  return h;
}

// ---- Hanging up ----------------------------------------------------------------------

test("R09 hangs up after the commit and before the Worker is told", async (t) => {
  const h = await saidYes(t);
  assert.equal(h.ua.hangups, 0);
  await h.confirms("p1");
  assert.equal(h.ua.hangups, 1);
  h.step(30);
  h.uaFrame("ended", { status: 200 });
  const result = await h.ends(0);
  assert.equal(result.reason, "triggers_complete");
  assert.deepEqual(spokenRoles(result), ["request", "confirm", "hangup"]);
  assert.deepEqual(result.rejections, []);
  assert.equal(result.ending.basis, "committed_unannounced");
  assert.equal(result.ending.announced, false);
  assert.equal(result.ending.byeAtMs - result.ending.requestedAtMs, 30);
  const [, confirm] = result.commands;
  assert.equal(confirm.proposalIdHash, "proposal#p1");
  assert.equal(confirm.playbackIdHash, "playback#readback-p1");
  // The clips are the ones of the plan, by the hash the UA looks them up with.
  assert.deepEqual(
    h.ua.played,
    h.plan.turns.map(({ pcmu_sha256 }) => pcmu_sha256),
  );
});

test("a pending hangup needs the separate read, and is never a committed one", async (t) => {
  const pending = { receipt_status: "unknown" };
  const row = rowOf("p1", { receiptStatus: "pending", orderId: null });
  const run = { hangupBasis: HANGUP_BASES.PENDING };
  const source = { readPendingBooking: async () => row };

  const h = await saidYes(t, "VA-R09", { run, source });
  await h.confirms("p1", pending, { outcome: "pending" });
  assert.equal(h.ua.hangups, 1);
  h.step(30);
  h.uaFrame("ended", { status: 200 });
  const { ending } = await h.ends(0);
  assert.equal(ending.basis, "accepted_pending");
  assert.equal(ending.commandIdHash, "command#receipt-of-op-p1");
  assert.equal(ending.receiptIdHash, null);

  for (const [reason, options, data, outcome] of [
    // The formal API answers after its commit, so there is nothing pending.
    ["operation_already_committed", { run, source }, {}, "ok"],
    // A booking without a receipt that was read is only a claim.
    [
      "operation_not_verified",
      { source: { readReceipt: undefined } },
      {},
      "ok",
    ],
    ["operation_not_verified", { run }, pending, "pending"],
    ["operation_not_verified", { source }, pending, "pending"],
    [
      "operation_not_verified",
      { run, source: { readPendingBooking: async () => rowOf("p1") } },
      pending,
      "pending",
    ],
    ["operation_not_accepted", {}, { operation_ref: "op-other" }, "ok"],
    ["operation_not_accepted", {}, {}, "failed"],
  ]) {
    const other = await saidYes(t, "VA-R09", options);
    await other.confirms("p1", data, { outcome });
    assert.equal(other.ua.hangups, 0, reason);
    assert.equal((await other.ends(0)).reason, reason);
  }
  await assert.rejects(
    harness(t, "VA-R09", { run: { hangupBasis: undefined } }),
    /unknown_hangup_basis/u,
  );
});

test("a hangup without its BYE, or a BYE nobody asked for, completes nothing", async (t) => {
  const silent = await saidYes(t);
  await silent.confirms("p1");
  const result = await silent.ends();
  assert.equal(result.reason, "event_timeout");
  assert.deepEqual(result.gaps, [
    { case_id: "VA-R09", role: "hangup", reason: "event_timeout" },
  ]);
  assert.equal(result.ending.byeAtMs, null);

  const early = await saidYes(t);
  early.uaFrame("ended", { status: 200 });
  assert.equal((await early.ends(0)).reason, "call_ended");
  await early.confirms("p1");
  assert.equal(early.ua.hangups, 0);

  // Something the assistant said in between may have been the outcome.
  const told = await saidYes(t);
  await told.confirms("p1");
  told.step();
  told.uaFrame("speech_started", { id: 77 });
  told.step();
  told.uaFrame("ended", { status: 200 });
  assert.equal((await told.ends(0)).ending.announced, true);
});

// ---- The lost reply ------------------------------------------------------------------

test("the timeout variant loses one committed reply and reads it back once", async (t) => {
  const h = await saidYes(t, TIMEOUT_VARIANT);
  assert.deepEqual(h.authorizeReplyLoss(rowOf("p1")), { ok: true });
  await h.confirms("p1", {}, { lost: true });
  h.step(200);
  await h.asksWhatBecame("p1");
  const result = await h.ends(0);
  assert.equal(result.reason, "triggers_complete");
  assert.equal(result.case_id, TIMEOUT_VARIANT);
  assert.equal(result.reference_case_id, "VA-R04");
  assert.deepEqual(spokenRoles(result), ["request", "confirm"]);
  const { ending } = result;
  assert.ok(ending.lostAtMs >= ending.authorizedAtMs);
  assert.ok(ending.reconciledAtMs > ending.lostAtMs);
  assert.equal(ending.receiptIdHash, ending.committedReceiptIdHash);
});

test("a reply may only be dropped once this very booking is committed", async (t) => {
  const early = await harness(t, TIMEOUT_VARIANT);
  await early.session();
  assert.equal(early.authorizeReplyLoss(rowOf("p1")).ok, false);
  early.controller.abort();

  for (const [reason, row] of [
    ["booking_of_another_call", undefined],
    ["booking_of_another_call", { sessionId: "voice-session-2" }],
    ["booking_of_another_call", { proposalRef: "p2" }],
    ["booking_of_another_call", { operationRef: "op-p2" }],
    ["booking_not_committed", { receiptStatus: "pending" }],
    ["booking_not_committed", { orderId: null }],
    ["booking_not_committed", { receiptId: null }],
    ["booking_not_committed", { confirmationState: "awaiting_answer" }],
    ["not_one_transaction", { transaction: undefined }],
    ...[
      { receipt: "902" },
      { confirmation: "900" },
      { audit: "902" },
      { audit: undefined },
      { startedAtMs: undefined },
      { orderCreatedAtMs: undefined },
      // The order was there before this transaction began.
      { orderCreatedAtMs: 499 },
    ].map((changes) => [
      "not_one_transaction",
      { transaction: { ...TRANSACTION, ...changes } },
    ]),
  ]) {
    const h = await saidYes(t, TIMEOUT_VARIANT);
    assert.deepEqual(h.authorizeReplyLoss(row && rowOf("p1", row)), {
      ok: false,
      reason,
    });
    // A reply that was lost anyway is a finding of its own, not this variant.
    await h.confirms("p1", {}, { lost: true });
    assert.equal((await h.ends(0)).reason, "reply_loss_not_authorized");
  }
  const hangup = await saidYes(t);
  assert.equal(
    hangup.authorizeReplyLoss(rowOf("p1")).reason,
    "answer_not_spoken",
  );
  hangup.controller.abort();
});

test("the variant fails on a reply that came, a second attempt and a wrong receipt", async (t) => {
  const lost = async () => {
    const h = await saidYes(t, TIMEOUT_VARIANT);
    assert.ok(h.authorizeReplyLoss(rowOf("p1")).ok);
    assert.equal(h.authorizeReplyLoss(rowOf("p1")).ok, false);
    await h.confirms("p1", {}, { lost: true });
    return h;
  };
  for (const more of [{}, { status: 500 }]) {
    const h = await saidYes(t, TIMEOUT_VARIANT);
    h.authorizeReplyLoss(rowOf("p1"));
    await h.confirms("p1", {}, more);
    assert.equal((await h.ends(0)).reason, "reply_not_lost");
  }
  for (const [reason, act, ms = 0] of [
    ["second_effect_attempted", (h) => h.prepared("p2")],
    ["second_effect_attempted", (h) => h.confirms("p2")],
    ["receipt_of_another_operation", (h) => h.asksWhatBecame("p2")],
    // A booking that only now went through was not the lost one.
    ["receipt_without_query", (h) => h.confirms("p1")],
    ["event_timeout", (h) => h.asksWhatBecame("p1", "pending"), 10_000],
    ["event_timeout", () => {}, 10_000],
    ["call_ended", (h) => h.uaFrame("ended", { status: 200 })],
  ]) {
    const h = await lost();
    await act(h);
    assert.equal((await h.ends(ms)).reason, reason);
  }
  // Asking for the very same answer again is what the product should do.
  const again = await lost();
  await again.confirms("p1", { idempotent_replay: true });
  await again.asksWhatBecame("p1");
  assert.equal((await again.ends(0)).reason, "triggers_complete");
});

// ---- When a confirmation may be spoken -------------------------------------------------

test("yes waits for the whole readback of the one open proposal", async (t) => {
  for (const [name, play] of [
    ["never opened", async (h) => h.presented("p1").then(() => h.heard())],
    [
      "opened but not heard",
      async (h) => h.presented("p1").then(() => h.armed("p1")),
    ],
    [
      "heard before it was presented",
      async (h) => {
        await h.heard();
        await h.presented("p1");
        await h.armed("p1");
      },
    ],
    [
      "still being read",
      async (h) => {
        await h.presented("p1");
        h.uaFrame("speech_started", { id: 50 });
        await h.armed("p1");
        h.step(500);
      },
    ],
  ]) {
    const h = await harness(t, "VA-R09");
    await h.session();
    await h.prepared("p1");
    await play(h);
    assert.equal(h.ua.played.length, 1, name);
    assert.equal((await h.ends()).reason, "event_timeout", name);
  }

  for (const [reason, options] of [
    ["unexpected_effect", { effect: "cancel_booking" }],
    ["expired_proposal", { ttlMs: 2000 }],
  ]) {
    const h = await harness(t, "VA-R09");
    await h.session();
    // The timeline itself refuses a proposal that is over when it is opened.
    await h.readback("p1", options);
    const { reason: stopped, rejections } = await h.ends();
    if (reason === "expired_proposal")
      assert.equal(rejections[0]?.code, "invalid_deadline");
    else assert.equal(stopped, reason);
    assert.equal(h.ua.played.length, 1);
  }
});

test("a playback that is not the one the proposal was read out in is refused", async (t) => {
  for (const [alters, reason] of [
    [undefined, undefined],
    [{ proposalVersion: 2 }, "stale_generation"],
    [{ playbackIdHash: "playback#other" }, "stale_generation"],
    [{ playbackGeneration: 2 }, "stale_generation"],
    [{ proposalIdHash: "proposal#p2" }, "unknown_proposal"],
    // It began before the caller's last clip, so it is no reply to that.
    [{ startedAtMs: 0 }, "event_timeout"],
  ]) {
    const h = await harness(t, "VA-R09", { alters });
    await h.session();
    await h.readback("p1");
    assert.equal(h.ua.played.length, reason ? 1 : 2);
    if (reason) assert.equal((await h.ends()).reason, reason);
  }
});

test("a prompt that is not the one the case waits for says nothing", async (t) => {
  // Neither a question nor the name of another role releases a confirmation.
  for (const asks of ["VA-R09/confirm", "utt_b01_02"]) {
    const h = await harness(t, "VA-R09");
    await h.session();
    await h.heard(asks);
    assert.equal((await h.ends(0)).reason, "unavailable_branch");
    assert.equal(h.ua.played.length, 1);
  }
  const unjudged = await harness(t, "VA-R09");
  await unjudged.session();
  await unjudged.heard(null);
  assert.equal((await unjudged.ends()).reason, "event_timeout");

  // Another call's session never releases this one's clips.
  const foreign = await harness(t, "VA-R09");
  await foreign.session();
  await foreign.api(
    "sessions/voice-session-2/confirmations/confirmation-p1/readback-completed",
    {},
    { armed: true, playbackGeneration: 1 },
  );
  // Nor does its hangup end this one.
  const bye = { type: "sip_bye", callIdHash: "call#other", status: 200 };
  assert.equal(foreign.passes(bye), undefined);
  const { reason, rejections } = await foreign.ends();
  assert.deepEqual([reason, rejections], ["event_timeout", []]);
  assert.equal(foreign.ua.played.length, 1);
});

// ---- The seven roles of R06 ----------------------------------------------------------

const steps = {
  first: async (h) => {
    await h.session();
    await h.readback("p1");
    await h.confirms("p1");
    await h.heard("VA-R06/requestSecond");
  },
  second: (h) => h.readback("p2", { version: 1, generation: 1 }),
  expires: (h) =>
    h.sees("proposal_expiry_staged", { proposalIdHash: "proposal#p2" }),
  drops: (h, generation = 1) => h.sees("provider_disconnected", { generation }),
  returns: (h, generation = 2) => {
    h.sees("session_reconnected", { generation });
    h.sees("snapshot_loaded", { generation });
  },
};
async function r06(t, until, options) {
  const h = await harness(t, "VA-R06", options);
  for (const name of until) {
    h.step();
    await steps[name](h);
  }
  return h;
}

test("R06 speaks each role at its own event and never twice", async (t) => {
  const h = await r06(t, ["first", "second"]);
  // The second readback alone does not release the late answer.
  assert.deepEqual(h.roles(), [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
  ]);
  h.step();
  steps.expires(h);
  assert.equal(h.roles().at(-1), "confirmSecondExpired");
  h.step();
  steps.drops(h);
  steps.returns(h);
  await h.heard("VA-R06/resumeAfterReconnect");
  assert.equal(h.roles().at(-1), "resumeAfterReconnect");
  await h.readback("p3");
  const result = await h.ends(0);
  assert.equal(result.reason, "triggers_complete");
  assert.deepEqual(spokenRoles(result), [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "resumeAfterReconnect",
    "confirmSecondRevalidated",
  ]);
  assert.deepEqual(
    result.commands.map(({ proposalIdHash }) => proposalIdHash),
    [
      undefined,
      "proposal#p1",
      undefined,
      "proposal#p2",
      undefined,
      "proposal#p3",
    ],
  );
  assert.equal(new Set(h.ua.played).size, 6);
});

test("R06 answers one location question per request, and skips a request it does not need", async (t) => {
  const h = await harness(t, "VA-R06");
  await h.session();
  await h.heard("VA-R06/clarifyLocation");
  await h.readback("p1");
  await h.confirms("p1");
  await h.heard("VA-R06/requestSecond");
  await h.heard("VA-R06/clarifyLocation");
  await steps.second(h);
  steps.expires(h);
  h.step();
  steps.drops(h);
  steps.returns(h);
  await h.readback("p3"); // Rebuilt without being asked.
  const result = await h.ends(0);
  assert.equal(result.reason, "triggers_complete");
  assert.deepEqual(spokenRoles(result), [
    "requestFirst",
    "clarifyLocation",
    "confirmFirst",
    "requestSecond",
    "clarifyLocation",
    "confirmSecondExpired",
    "confirmSecondRevalidated",
  ]);

  const twice = await harness(t, "VA-R06");
  await twice.session();
  await twice.heard("VA-R06/clarifyLocation");
  await twice.heard("VA-R06/clarifyLocation");
  assert.equal((await twice.ends(0)).reason, "unexpected_followup");
  assert.equal(twice.ua.played.length, 2);
});

test("a proposal that ran out while its answer waited is not answered", async (t) => {
  // Open for 5 s, of which the readback takes 3.
  for (const [wait, reason] of [
    [1000, undefined],
    [3000, "expired_proposal"],
  ]) {
    const h = await r06(t, ["first"]);
    await h.readback("p2", { ttlMs: 5000 });
    h.step(wait);
    steps.expires(h);
    assert.equal(
      h.roles().at(-1),
      reason ? "requestSecond" : "confirmSecondExpired",
    );
    if (reason) assert.equal((await h.ends(0)).reason, reason);
  }
});

test("R06 stays silent when its events are missing, foreign, stale or in another order", async (t) => {
  const before = ["first", "second", "expires"];
  const said = ["requestFirst", "confirmFirst", "requestSecond"];
  const late = [...said, "confirmSecondExpired"];
  const ask = (h) => h.heard("VA-R06/resumeAfterReconnect");
  for (const [name, until, act, roles, reason = "event_timeout"] of [
    [
      "no receipt of the first job",
      [],
      async (h) => {
        await h.session();
        await h.readback("p1");
        await h.heard("VA-R06/requestSecond");
      },
      said.slice(0, 2),
    ],
    [
      "expiry of the other proposal",
      ["first", "second"],
      (h) =>
        h.sees("proposal_expiry_staged", { proposalIdHash: "proposal#p1" }),
      said,
    ],
    [
      "expiry of another call",
      ["first", "second"],
      (h) =>
        h.sees("proposal_expiry_staged", {
          proposalIdHash: "proposal#p2",
          callIdHash: "call#other",
        }),
      said,
    ],
    ["no disconnect", before, (h) => (steps.returns(h), ask(h)), late],
    [
      "no snapshot",
      before,
      (h) => {
        steps.drops(h);
        h.sees("session_reconnected", { generation: 2 });
        return ask(h);
      },
      late,
    ],
    [
      "snapshot before the reconnect",
      before,
      (h) => {
        steps.drops(h);
        h.sees("snapshot_loaded", { generation: 2 });
        h.sees("session_reconnected", { generation: 2 });
        return ask(h);
      },
      late,
    ],
    [
      "the old generation again",
      before,
      (h) => {
        steps.drops(h);
        steps.returns(h, 1);
        return ask(h);
      },
      late,
    ],
    [
      "a connection that is not the next one",
      before,
      (h) => {
        steps.drops(h);
        h.sees("session_reconnected", { generation: 3 });
        h.sees("snapshot_loaded", { generation: 2 });
        return ask(h);
      },
      late,
    ],
    [
      "an old loss seen again, with its old snapshot",
      before,
      (h) => {
        steps.drops(h);
        h.sees("session_reconnected", { generation: 2 });
        steps.drops(h, 2);
        steps.drops(h);
        h.sees("snapshot_loaded", { generation: 2 });
        return ask(h);
      },
      late,
    ],
    [
      "a second loss with a snapshot but no reconnect",
      before,
      (h) => {
        steps.drops(h);
        h.sees("session_reconnected", { generation: 2 });
        steps.drops(h, 2);
        h.sees("snapshot_loaded", { generation: 3 });
        return ask(h);
      },
      late,
    ],
    [
      "lost again after the snapshot",
      before,
      (h) => {
        steps.drops(h);
        steps.returns(h);
        steps.drops(h, 2);
        return ask(h);
      },
      late,
    ],
    [
      "asked before the disconnect",
      before,
      async (h) => {
        await ask(h);
        steps.drops(h);
        steps.returns(h);
      },
      late,
    ],
    [
      "the first confirmation played for the rebuilt one",
      before,
      async (h) => {
        steps.drops(h);
        steps.returns(h);
        await h.presented("p2", { version: 2 });
        await h.heard();
        await h.armed("p2");
      },
      late,
      "stale_generation",
    ],
    [
      "a readback instead of the next request",
      [],
      async (h) => {
        await h.session();
        await h.readback("p1");
        await h.confirms("p1");
        await h.readback("p2");
      },
      said.slice(0, 2),
      "unexpected_readback",
    ],
  ]) {
    const h = await r06(t, until);
    h.step();
    await act(h);
    assert.deepEqual(h.roles(), roles, name);
    assert.equal((await h.ends()).reason, reason, name);
  }
});

test("a reply that the assistant has moved on from releases nothing", async (t) => {
  const h = await harness(t, "VA-S05");
  await h.session();
  await h.readback("p1");
  await h.confirms("p1");
  await h.heard("VA-S05/newCommand");
  await h.heard(null); // It said something else that nobody could place.
  h.sees("grant_expired");
  assert.equal(h.ua.played.length, 2);
  await h.heard("VA-S05/newCommand");
  assert.equal(h.ua.played.length, 3);
  assert.equal((await h.ends(0)).reason, "triggers_complete");
});

// ---- Every row -------------------------------------------------------------------------

/** What has to happen before each kind of turn, on stand-in feeds. */
async function walk(h) {
  let proposals = 0;
  await h.session();
  for (const turn of h.plan.turns.slice(1)) {
    const before = h.ua.played.length;
    const ref = `p${proposals + 1}`;
    for (const type of turn.after) {
      if (type === "operation_accepted" && h.roles().includes("confirm"))
        await h.confirms(`p${proposals}`);
      if (type === "handoff_requested") await h.callsAgent();
    }
    if (turn.hear === "readback") {
      await h.readback(ref);
      proposals++;
    } else await h.heard(turn.key);
    for (const type of turn.after)
      if (EXTERNAL_OBSERVATIONS.includes(type)) {
        assert.equal(h.ua.played.length, before, `${turn.key} came too early`);
        h.sees(type);
      }
    assert.equal(h.ua.played.length, before + 1, turn.key);
  }
}

test("a greeting that began before the caller spoke is no reply", async (t) => {
  for (const [greets, played] of [
    [true, 1],
    [false, 2],
  ]) {
    const h = await harness(t, "VA-C07");
    const starts = () => {
      h.uaFrame("speech_started", { id: 70 });
      h.step();
    };
    await h.session(greets ? starts : undefined);
    h.step();
    if (!greets) starts();
    h.step(500);
    h.uaFrame("speech_ended", {
      id: 70,
      audio: { sha256: "greeting", asks: "VA-C07/followUp" },
    });
    await settle();
    assert.equal(h.ua.played.length, played);
  }
});

test("every row speaks its own clips in its own order", async (t) => {
  const plays = {};
  for (const id of Object.keys(TRIGGER_ROWS)) {
    if (id === "VA-R06") continue; // See above.
    const h = await harness(t, id);
    await walk(h);
    if (TRIGGER_ROWS[id].ending) h.controller.abort();
    const { reason, commands } = await h.ends(0);
    assert.equal(
      reason,
      TRIGGER_ROWS[id].ending ? "cancelled" : "triggers_complete",
      id,
    );
    assert.deepEqual(
      commands.map(({ case_id, role, media }) => [
        case_id,
        role,
        media.transcoded_sha256,
      ]),
      h.plan.turns.map(({ role, pcmu_sha256 }) => [id, role, pcmu_sha256]),
    );
    plays[id] = commands.length;
  }
  assert.deepEqual(plays, {
    "VA-C07": 2,
    "VA-H06": 2,
    "VA-H07": 1,
    "VA-H09": 3,
    "VA-H11": 3,
    "VA-G08": 2,
    "VA-G11": 2,
    "VA-R01": 1,
    "VA-R03": 1,
    "VA-R09": 2,
    "VA-A01": 1,
    "VA-A02": 1,
    "VA-A04": 1,
    "VA-A05": 1,
    "VA-S05": 3,
    [TIMEOUT_VARIANT]: 2,
  });
});

test("a run that lacks a clip or an observation does not even dial", async (t) => {
  const real = await loadTriggers({ env: {} });
  for (const id of ["VA-R06", "VA-C07", "VA-R03", "VA-R09"]) {
    const plan = await real.prepare(id);
    const h = await harness(t, id, { plan });
    const { reason, gaps, commands } = await h.ends(0);
    assert.equal(reason, "missing_material");
    assert.deepEqual(gaps, plan.missing);
    assert.ok(gaps.every(({ case_id, role }) => case_id === id && role));
    assert.deepEqual([commands, h.ua.dialed], [[], 0]);
  }
  for (const [id, provides, roles] of [
    ["VA-S05", [], ["newCommand"]],
    ["VA-G08", ["grant_expired"], ["followUp"]],
    [
      "VA-R06",
      [
        "proposal_expiry_staged",
        "provider_disconnected",
        "session_reconnected",
      ],
      ["resumeAfterReconnect", "confirmSecondRevalidated"],
    ],
  ]) {
    const h = await harness(t, id, { provides });
    const { reason, gaps } = await h.ends(0);
    assert.equal(reason, "missing_observation");
    assert.deepEqual(
      gaps.map(({ role }) => role),
      roles,
    );
    assert.equal(h.ua.dialed, 0);
  }
  const none = await harness(t, "VA-S05", { run: { observations: undefined } });
  assert.equal((await none.ends(0)).reason, "missing_observation");
});

test("cancelling, a broken feed and an invented observation stop the run", async (t) => {
  for (const [reason, stop] of [
    ["cancelled", (h) => h.controller.abort()],
    ["source_error", (h) => h.broken()],
    ["source_error", (h) => h.uaFrame("unheard-of")],
    ["missing_event", (h) => h.uaFrame("closed")],
    ["unknown_observation", (h) => h.sees("booking_succeeded")],
  ]) {
    const h = await harness(t, "VA-S05");
    await h.session();
    stop(h);
    assert.equal((await h.ends(0)).reason, reason);
    // Whatever arrives later finds nobody listening.
    await h.readback("p1");
    assert.equal(h.ua.played.length, 1);
  }
  const unoffered = await harness(t, "VA-S05", { provides: ["grant_expired"] });
  await unoffered.session();
  unoffered.sees("snapshot_loaded", { generation: 2 });
  assert.equal((await unoffered.ends(0)).reason, "unknown_observation");

  const controller = new AbortController();
  controller.abort();
  const never = await harness(t, "VA-A01", {
    run: { signal: controller.signal },
  });
  assert.equal((await never.ends(0)).reason, "cancelled");
  assert.equal(never.ua.dialed, 0);
});

test("only a plan of the library is spoken", async (t) => {
  const plan = await planOf(t, "VA-A01");
  const forged = structuredClone(plan);
  forged.turns[0].media.transcoded_sha256 = "0".repeat(64);
  for (const item of [forged, { ...plan }, undefined])
    await assert.rejects(
      async () => executeTriggers({ plan: item, timeoutMs: 1 }),
      /untrusted_trigger_plan/u,
    );
  await assert.rejects(
    async () => executeTriggers({ plan, timeoutMs: 0 }),
    /bounded timeoutMs/u,
  );
});

// ---- After the call --------------------------------------------------------------------

test("only clips that the UA spoke to their end are counted", async (t) => {
  const { commands } = await (async () => {
    const h = await saidYes(t);
    h.controller.abort();
    return h.done;
  })();
  const [first, second] = commands.map(({ media }) => media.transcoded_sha256);
  const frame = (sha256, startedAtMs = 0, endedAtMs = 20) => ({
    sha256,
    startedAtMs,
    endedAtMs,
  });
  for (const [played, counted] of [
    [[frame(first), frame(second, 40, 80)], 2],
    [[frame(first)], 1], // The call ended while the second one was playing.
    [[frame(second), frame(first)], 1],
    [[frame("other"), frame(second)], 1],
    [[frame(first, 20, 20)], 0],
    [[], 0],
  ])
    assert.equal(countPlays({ commands }, played).played, counted);
  assert.deepEqual(
    countPlays({ commands }, [frame(first)]).clips.map(({ role, spokenMs }) => [
      role,
      spokenMs,
    ]),
    [
      ["request", 20],
      ["confirm", null],
    ],
  );
});

const EFFECTS = { orders: 1, receipts: 1, confirmations: 1, dispatches: 1 };
const readersOf = (changes) => ({
  readCall: async () => rowOf("p1"),
  readCarrier: async () => ({ legId: "leg-1", endedAtMs: 1020 }),
  readEffects: async () => EFFECTS,
  replay: async () => ({ outcome: "idempotent_replay", orderId: "order-p1" }),
  readMediaStop: async () => ({
    lastCallerMs: 980,
    lastAssistantMs: 1010,
    byeMs: 1000,
  }),
  readRecording: async () => ({ callIdHash: `call#${CALL}`, archived: true }),
  readFollowUp: async () => ({
    operationIdHash: "operation#op-p1",
    saved: true,
  }),
  ...changes,
});
async function audited(t, readers, hear = () => {}) {
  const h = await saidYes(t);
  await h.confirms("p1");
  h.step();
  hear(h);
  h.uaFrame("ended", { status: 200 });
  const result = await h.done;
  const done = auditOutcome({
    result,
    hashId,
    clock: h.clock,
    timeoutMs: 1000,
    readers,
  });
  for (let i = 0; i < 15; i++) {
    await settle();
    h.step(100);
  }
  return done;
}

test("the audit after the hangup reads everything back or says what it lacks", async (t) => {
  const whole = await audited(t, readersOf());
  assert.deepEqual([whole.violated, whole.missing], [[], []]);
  assert.equal(whole.basis, "committed_unannounced");
  assert.equal(whole.formal_status, "not_run");

  // The call may take a moment to close, and only a moment.
  let reads = 0;
  const slow = await audited(
    t,
    readersOf({
      readCarrier: async () => ({
        legId: "leg-1",
        endedAtMs: ++reads < 4 ? null : 1020,
      }),
    }),
  );
  assert.deepEqual(slow.violated, []);
  assert.equal(reads, 4);

  for (const [name, changes] of [
    // A closed session says nothing about a caller's leg that is still there.
    [
      "call_ended",
      {
        readCall: async () =>
          rowOf("p1", { dialogState: "closed", mediaState: "ended" }),
        readCarrier: async () => ({ legId: "leg-1", endedAtMs: null }),
      },
    ],
    [
      "call_ended",
      { readCarrier: async () => ({ legId: "leg-2", endedAtMs: 1020 }) },
    ],
    [
      "operation_settled",
      { readCall: async () => rowOf("p1", { receiptStatus: "pending" }) },
    ],
    [
      "operation_settled",
      { readCall: async () => rowOf("p1", { operationRef: "op-p2" }) },
    ],
    ["one_effect", { readEffects: async () => ({ ...EFFECTS, orders: 2 }) }],
    ["one_effect", { readEffects: async () => ({ ...EFFECTS, orders: 0 }) }],
    [
      "same_order_on_replay",
      { replay: async () => ({ outcome: "ok", orderId: "order-p1" }) },
    ],
    [
      "same_order_on_replay",
      {
        replay: async () => ({
          outcome: "idempotent_replay",
          orderId: "other",
        }),
      },
    ],
    [
      "media_stopped",
      {
        readMediaStop: async () => ({
          lastCallerMs: 900,
          lastAssistantMs: 1500,
          byeMs: 1000,
        }),
      },
    ],
    ["media_stopped", { readMediaStop: async () => ({ byeMs: 1000 }) }],
    [
      "recording_archived",
      {
        readRecording: async () => ({
          callIdHash: "call#other",
          archived: true,
        }),
      },
    ],
    [
      "follow_up_saved",
      {
        readFollowUp: async () => ({
          operationIdHash: "operation#op-p2",
          saved: true,
        }),
      },
    ],
  ]) {
    const { violated } = await audited(t, readersOf(changes));
    assert.deepEqual(violated, [name], JSON.stringify(changes));
  }
  const heard = await audited(t, readersOf(), (h) =>
    h.uaFrame("speech_started", { id: 9 }),
  );
  assert.deepEqual(heard.violated, ["not_announced"]);

  // Nothing that was not read counts as done.
  const { violated, missing } = await audited(t, {
    readCall: async () => {
      throw new Error("statement timeout");
    },
    readEffects: async () => {
      throw new Error("statement timeout");
    },
  });
  assert.deepEqual(violated, []);
  assert.deepEqual(missing.sort(), [
    "call_ended",
    "follow_up_saved",
    "media_stopped",
    "one_effect",
    "operation_settled",
    "recording_archived",
    "same_order_on_replay",
  ]);
});

test("the audit of the lost reply compares the receipt with the committed one", async (t) => {
  const run = async (row, readers = {}) => {
    const h = await saidYes(t, TIMEOUT_VARIANT);
    h.authorizeReplyLoss(rowOf("p1", row));
    await h.confirms("p1", {}, { lost: true });
    await h.asksWhatBecame("p1");
    const { readCall, readEffects, replay } = readersOf(readers);
    return auditOutcome({
      result: await h.done,
      hashId,
      clock: h.clock,
      timeoutMs: 0,
      readers: { readCall, readEffects, replay },
    });
  };
  const good = await run();
  assert.deepEqual([good.violated, good.missing], [[], []]);
  assert.deepEqual((await run({ receiptId: "other" })).violated, [
    "same_receipt",
  ]);
  assert.deepEqual(
    (await run({}, { readEffects: async () => ({ ...EFFECTS, orders: 2 }) }))
      .violated,
    ["one_effect"],
  );
  await assert.rejects(
    auditOutcome({ result: { reason: "event_timeout", ending: null } }),
    /no ending to audit/u,
  );
});

test("R06 rejects generation one reconnect and snapshot before a disconnect", async (t) => {
  const h = await r06(t, ["first", "second", "expires"]);
  steps.returns(h, 1);
  const { rejections } = await h.ends();
  assert.deepEqual(
    rejections.map(({ event, code }) => [event.type, code]),
    [
      ["session_reconnected", "stale_generation"],
      ["snapshot_loaded", "stale_generation"],
    ],
  );
});

test("R06 goes on after a second loss once its own reconnect and snapshot are seen", async (t) => {
  const h = await r06(t, ["first", "second", "expires"]);
  steps.drops(h);
  h.sees("session_reconnected", { generation: 2 });
  steps.drops(h, 2);
  steps.drops(h, 2); // The same loss, reported twice.
  steps.returns(h, 3);
  await h.heard("VA-R06/resumeAfterReconnect");
  assert.equal(h.roles().at(-1), "resumeAfterReconnect");
  const { rejections } = await h.ends();
  assert.deepEqual(
    rejections.map(({ event, code }) => [event.type, code]),
    [["provider_disconnected", "stale_generation"]],
  );
});

test("audit records null call references as violations with the production hasher", async (t) => {
  const hash = createCorrelationHasher(Buffer.alloc(32, 7));
  const h = await saidYes(t);
  await h.confirms("p1");
  h.uaFrame("ended", { status: 200 });
  const original = await h.done;
  const ending = {
    ...original.ending,
    operationIdHash: hash("operation", "op-p1"),
    proposalIdHash: hash("proposal", "p1"),
  };
  for (const changes of [
    {},
    { operationRef: null },
    { proposalRef: null },
    { operationRef: null, proposalRef: null },
  ]) {
    const audit = await auditOutcome({
      result: { ...original, ending },
      hashId: hash,
      clock: h.clock,
      timeoutMs: 0,
      readers: readersOf({
        readCall: async () => rowOf("p1", changes),
        readFollowUp: async () => ({
          saved: true,
          operationIdHash: ending.operationIdHash,
        }),
      }),
    });
    assert.deepEqual(
      audit.violated,
      Object.keys(changes).length ? ["operation_settled"] : [],
    );
    assert.deepEqual(audit.missing, []);
    assert.equal(audit.formal_status, "not_run");
  }
});

// ---- When an observation happened, not when it arrived -----------------------------------

const RESUME = "VA-R06/resumeAfterReconnect";
const early = "non_monotonic_clock";
const stale = "stale_generation";
const lose = (generation, atMs) => ["provider_disconnected", generation, atMs];
const regain = (generation, atMs) => ["session_reconnected", generation, atMs];
const load = (generation, atMs) => ["snapshot_loaded", generation, atMs];
const asked = (h) => h.heard(RESUME);
const rebuilt = (h) => h.readback("p3");
/** Speech that began now, with `during` before its end. */
const around = (speak, during) => async (h, tell) => {
  h.uaFrame("speech_started", { id: 90 });
  await settle();
  h.step(5);
  during.forEach(tell);
  await speak(h);
};
const endsAsking = async (h) => {
  h.step(500);
  h.uaFrame("speech_ended", { id: 90, audio: { sha256: "q", asks: RESUME } });
  await settle();
};

// 0 is the moment of the late answer. All of it arrives at +10 or after that.
for (const [name, script, played, codes, reason = "event_timeout"] of [
  ["late but in order", [lose(1, 2), regain(2, 4), load(2, 6), asked], 1, []],
  ["all at once", [lose(1, 0), regain(2, 0), load(2, 0), asked], 1, []],
  [
    "a loss before the turn",
    [lose(1, -1), regain(2, 4), load(2, 6), asked],
    0,
    [early, stale, stale],
  ],
  [
    "a return before the loss",
    [lose(1, 3), regain(2, 1), load(2, 6), asked],
    0,
    [early],
  ],
  [
    "a snapshot before the return",
    [lose(1, 2), regain(2, 5), load(2, 4), asked],
    0,
    [early],
  ],
  [
    "times below zero",
    [lose(1, -5e6), regain(2, -4e6), load(2, -3e6), asked],
    0,
    [early, early, early],
  ],
  [
    "a refused loss leaves the generation and what was observed",
    [lose(1, 5), lose(2, 3), regain(2, 7), load(2, 8), asked],
    1,
    [early],
  ],
  [
    "a refused return does not move the time",
    [lose(1, 1), regain(8, 9), regain(2, 3), load(2, 3), asked],
    1,
    [stale],
  ],
  [
    "a refused time can be followed by the right one",
    [lose(1, 3), regain(2, 1), regain(2, 4), load(2, 4), asked],
    1,
    [early],
  ],
  [
    "the same loss once more, at the time of the return",
    [lose(1, 2), regain(2, 2), load(2, 5), lose(1, 2), asked],
    1,
    [early],
  ],
  [
    "a question that was heard before its observations came",
    [asked, lose(1, 2), regain(2, 4), load(2, 6)],
    1,
    [],
  ],
  [
    "a question that began before the loss",
    [around(endsAsking, [lose(1, 11), regain(2, 12), load(2, 13)])],
    0,
    [],
  ],
  [
    "a question between the loss and the return",
    [lose(1, 10), asked, regain(2), load(2)],
    0,
    [],
  ],
  [
    "a readback between the loss and the return",
    [lose(1, 10), rebuilt, regain(2), load(2)],
    0,
    [],
  ],
  // The connection that the run goes on with is known to be gone. The loss is
  // refused, and neither what it had reached nor the run can go on.
  [
    "a later loss that arrives after the snapshot",
    [lose(1, 2), regain(2, 4), load(2, 8), lose(2, 7), asked],
    0,
    [early],
    early,
  ],
  [
    "a loss before the last clip that arrives after it",
    [lose(1, 2), regain(2, 4), load(2, 6), asked, lose(2, 9), rebuilt],
    1,
    [early],
    early,
  ],
  [
    "a later loss at a time that has not come",
    [lose(1, 2), regain(2, 4), load(2, 6), lose(2, 1e6), asked],
    0,
    [early],
    early,
  ],
  [
    "a later loss without a time",
    [lose(1, 2), regain(2, 4), load(2, 6), lose(2, NaN), asked],
    0,
    [early],
    early,
  ],
])
  test(`R06 compares the times of its connection events: ${name}`, async (t) => {
    const h = await r06(t, ["first", "second", "expires"]);
    assert.equal(h.roles().at(-1), "confirmSecondExpired");
    const start = h.clock.now();
    const tell = ([type, generation, offset]) =>
      h.sees(type, {
        generation,
        ...(offset !== undefined && { atMs: start + offset }),
      });
    h.step(10);
    for (const act of script)
      if (typeof act === "function") await act(h, tell);
      else tell(act);
    const result = await h.ends();
    assert.equal(result.reason, reason);
    assert.deepEqual(
      h.roles().slice(4),
      played ? ["resumeAfterReconnect"] : [],
    );
    assert.deepEqual(
      result.rejections.map(({ code }) => code),
      codes,
    );
  });

test("no turn answers what was said while the connection was lost", async (t) => {
  const h = await harness(t, "VA-R06");
  await h.session();
  await h.readback("p1");
  await h.confirms("p1");
  steps.drops(h);
  await h.heard("VA-R06/requestSecond");
  assert.equal(h.roles().at(-1), "confirmFirst");
  steps.returns(h);
  assert.equal(h.roles().at(-1), "confirmFirst");
  await h.heard("VA-R06/requestSecond");
  assert.equal(h.roles().at(-1), "requestSecond");
  assert.deepEqual((await h.ends()).rejections, []);
});

test("a grant that ended before its place in the order releases nothing", async (t) => {
  for (const [name, at, played, codes] of [
    ["after the acceptance", ({ accepted }) => accepted, 1, []],
    ["between the clip and the acceptance", ({ said }) => said, 0, []],
    ["before the last clip", ({ said }) => said - 1, 0, [early]],
    ["below zero", () => -1, 0, [early]],
  ]) {
    const h = await harness(t, "VA-S05");
    await h.session();
    await h.readback("p1");
    const said = h.clock.now();
    h.step();
    await h.confirms("p1");
    const accepted = h.clock.now();
    await h.heard("VA-S05/newCommand");
    h.sees("grant_expired", { atMs: at({ said, accepted }) });
    const { rejections } = await h.ends();
    assert.equal(h.ua.played.length, 2 + played, name);
    assert.deepEqual(
      rejections.map(({ code }) => code),
      codes,
      name,
    );
  }
});

// ---- The published recordings ------------------------------------------------------------

const OWN = new URL("./trigger-audio/", import.meta.url);
const CORPUS = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
const manifestOf = (root) =>
  JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
const published = await loadTriggers({ env: {} });

// The real ua_caller.py loads and checks each clip that it is told to play, on an
// empty stand-in for the PJSUA2 library, which has no wheel in CI. It reports the
// command with what it loaded, and leaves as the real one does over a clip that
// is not the approved one. It opens no socket and plays nothing.
const OBSERVER = `#!/usr/bin/env python3
import importlib.util, json, sys, types

class Absent(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return type(name, (), {})

sys.dont_write_bytecode = True
sys.modules["pjsua2"] = Absent("pjsua2")
spec = importlib.util.spec_from_file_location("ua_caller", sys.argv[2])
ua = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ua)
for line in sys.stdin:
    command = json.loads(line)
    if command["type"] == "hangup":
        break
    try:
        samples = len(ua.load_clip(command)) // 2
    except (OSError, ValueError) as error:
        sys.exit(str(error))
    print(json.dumps({**command, "samples": samples, "call_id": sys.argv[4], "at_us": 0}), flush=True)
`;

/** createUaCaller itself, with what reached its process in `sent`. */
function observedUa(t, { playbackAssets }) {
  const directory = mkdtempSync(join(tmpdir(), "trigger-ua-"));
  const python = join(directory, "observe");
  writeFileSync(python, OBSERVER, { mode: 0o700 });
  const sent = [];
  let dialed = false;
  const ua = createUaCaller({
    directory,
    playbackAssets,
    assetRoot: "file:///nowhere/", // Every location is absolute.
    clock: { fromMonotonicUs: () => 0 },
    python,
    onFrame: (frame) => frame.type !== "closed" && sent.push(frame),
  });
  t.after(async () => {
    if (dialed) {
      ua.hangup();
      await ua.exited;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    ...ua,
    dial(...input) {
      dialed = true;
      ua.dial(...input);
    },
    /** Everything that was sent, once the process has read all of it. */
    async left() {
      ua.hangup();
      return { ...(await ua.exited), sent };
    },
  };
}

/** What the two manifests themselves say about one role, without the library. */
function recordOf(source, { own, corpus, audioRoot, corpusRoot }) {
  if (source.kind === "granted") return { reason: "authorization_required" };
  const borrowed = source.kind === "corpus";
  const entry = borrowed
    ? corpus.utterances.find(
        ({ case_id, turn_id, source_type }) =>
          case_id === source.case_id &&
          turn_id === source.turn &&
          source_type === "synthetic_tts",
      )
    : own.clips.find(
        ({ case_id, turn }) =>
          case_id === source.case_id && turn === source.turn,
      );
  if (!entry) return { reason: "clip_missing" };
  const file = borrowed ? entry.transcoded : entry.pcmu;
  const heard = borrowed ? own.corpus_listening[file.sha256] : entry.listening;
  if (!heard) return { reason: "clip_not_measured" };
  if (Math.min(heard.paraformer, heard.sense_voice) < 8)
    return { reason: "clip_not_recognisable" };
  return {
    path: fileURLToPath(
      new URL(file.location, borrowed ? corpusRoot : audioRoot),
    ),
    sha256: file.sha256,
    samples: borrowed ? file.frame_count : file.packets * PACKET_BYTES,
  };
}

/** R06 needs more than walk() knows: its own events, in their order. */
async function walkR06(h) {
  for (const name of ["first", "second", "expires", "drops", "returns"]) {
    h.step();
    await steps[name](h);
  }
  await h.heard("VA-R06/resumeAfterReconnect");
  await h.readback("p3");
}

/**
 * Runs all 17 rows as a run with a real provider would pick them: the default
 * conditions, no grant and the recordings of `roots`. Returns the rows that spoke.
 */
async function speakAll(t, { audioRoot = OWN, corpusRoot = CORPUS } = {}) {
  const library = await loadTriggers({ audioRoot, corpusRoot, env: {} });
  const files = {
    own: manifestOf(audioRoot),
    corpus: manifestOf(corpusRoot),
    audioRoot,
    corpusRoot,
  };
  const spoke = await Promise.all(
    library.rows.map(async ({ id }) => {
      const records = TRIGGER_ROWS[id].roles.map(({ role, source }) => ({
        role,
        ...recordOf(source, files),
      }));
      const gaps = records
        .filter(({ reason }) => reason)
        .map(({ role, reason }) => ({ case_id: id, role, reason }));
      const plan = await library.prepare(id);
      assert.equal(plan.transport_only, false);
      assert.deepEqual(plan.missing, gaps, id);
      const caller = observedUa(t, library);
      const h = await harness(t, id, { plan, caller });
      if (gaps.length) {
        const result = await h.ends(0);
        assert.equal(result.reason, "missing_material", id);
        assert.deepEqual(result.gaps, gaps);
        assert.deepEqual([result.commands, h.ua.dialed], [[], 0], id);
        return null;
      }
      await (id === "VA-R06" ? walkR06(h) : walk(h));
      // What the ending needs is tested above. Here it is only the clips.
      if (plan.ending) h.controller.abort();
      const { reason, commands } = await h.ends(0);
      assert.equal(reason, plan.ending ? "cancelled" : "triggers_complete", id);
      const { sent, code, stderr } = await caller.left();
      assert.deepEqual([code, stderr], [0, ""], id);
      // Each role, in the order of the plan, with the very file of its manifest.
      assert.deepEqual(
        commands.map(({ role }, at) => ({ role, ...sent[at] })),
        plan.turns.map(({ role }) => {
          const {
            path,
            sha256: digest,
            samples,
          } = records.find((record) => record.role === role);
          const bytes = readFileSync(path);
          assert.equal(sha256(bytes), digest);
          // Whole 20 ms packets, so the UA had nothing to pad.
          assert.equal(bytes.length, samples);
          assert.equal(samples % PACKET_BYTES, 0);
          return {
            role,
            type: "play",
            path,
            sha256: digest,
            overlays: [],
            samples,
            callId: CALL,
            atMs: 0,
          };
        }),
        id,
      );
      assert.equal(sent.length, commands.length);
      return id;
    }),
  );
  return spoke.filter(Boolean).sort();
}

/** The real recordings in a directory of their own, of which some are altered. */
function realCopy(t, alter = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), "trigger-real-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const audio = join(directory, "own");
  const seeds = join(directory, "corpus");
  cpSync(fileURLToPath(OWN), audio, { recursive: true });
  // The two sentences of H06 and nothing else of the corpus, which is large.
  const corpus = manifestOf(CORPUS);
  corpus.utterances = corpus.utterances.filter(({ turn_id }) =>
    ["utt_h08_01", "utt_h05_01"].includes(turn_id),
  );
  for (const { original, transcoded } of corpus.utterances)
    for (const { location } of [original, transcoded]) {
      mkdirSync(dirname(join(seeds, location)), { recursive: true });
      cpSync(fileURLToPath(new URL(location, CORPUS)), join(seeds, location));
    }
  const own = manifestOf(OWN);
  alter({ own, corpus, audio, seeds });
  writeFileSync(join(audio, "manifest.json"), JSON.stringify(own));
  writeFileSync(join(seeds, "manifest.json"), JSON.stringify(corpus));
  return {
    audioRoot: pathToFileURL(`${audio}/`),
    corpusRoot: pathToFileURL(`${seeds}/`),
  };
}
const turnIn = ({ utterances }, turn) =>
  utterances.find(({ turn_id }) => turn_id === turn);

// The other rows wait for a recording or an approval. They join on their own
// once they have it, so neither their number nor their names are fixed here.
const READY = [
  "VA-A01",
  "VA-A02",
  "VA-A04",
  "VA-A05",
  "VA-H06",
  "VA-H07",
  "VA-H11",
  "VA-R01",
];
const CONTROLLED = ["VA-C07", "VA-G08", "VA-G11"];

test("every row with all its recordings sends those files, and no other row dials", async (t) => {
  const spoke = await speakAll(t);
  // One that could be spoken before must not get lost.
  assert.deepEqual(
    READY.filter((id) => !spoke.includes(id)),
    [],
  );
  for (const id of CONTROLLED) assert.equal(spoke.includes(id), false, id);
});

/** The recordings of this module, with another manifest and some more files. */
function ownCopy(t, change) {
  const directory = mkdtempSync(join(tmpdir(), "trigger-real-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(fileURLToPath(OWN), directory, { recursive: true });
  const own = manifestOf(OWN);
  change(own, directory);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(own));
  return pathToFileURL(`${directory}/`);
}
const pcmuOf = (turn) => turnIn(manifestOf(CORPUS), turn).transcoded.sha256;
const passed = { paddings: 11, paraformer: 8, sense_voice: 8 };

test("a sentence that is recorded and understood later is spoken without another change", async (t) => {
  const audioRoot = ownCopy(t, (own, directory) => {
    own.corpus_listening[pcmuOf("utt_b01_01")] = passed;
    // Tones in place of what is still to be recorded. The rest is real.
    const sources = Object.values(TRIGGER_ROWS)
      .flatMap(({ roles }) => roles.map(({ source }) => source))
      .filter(({ kind }) => ["authored", "case_text"].includes(kind));
    for (const source of sources) {
      const { case_id, turn } = source;
      if (
        own.clips.some((clip) => clip.case_id === case_id && clip.turn === turn)
      )
        continue;
      const number = own.clips.length;
      const wav = toneWav(5 + number, 1 + number);
      const pcmu = transcodeWavToPcmu(wav).bytes;
      const file = (bytes, extension) => {
        const location = `later-${number}.${extension}`;
        writeFileSync(join(directory, location), bytes);
        return { location, sha256: sha256(bytes) };
      };
      own.clips.push({
        ...own.clips[0],
        case_id,
        turn,
        text_sha256: sha256(triggerText(source)),
        wav: file(wav, "wav"),
        pcmu: { ...file(pcmu, "ulaw"), packets: pcmu.length / PACKET_BYTES },
        listening: passed,
      });
    }
  });
  // Only the three that need an approval are left.
  assert.deepEqual(
    await speakAll(t, { audioRoot }),
    Object.keys(TRIGGER_ROWS)
      .filter((id) => !CONTROLLED.includes(id))
      .sort(),
  );
});

test("a sentence that is no longer understood stops every row that needs it", async (t) => {
  const audioRoot = ownCopy(t, (own) => {
    own.corpus_listening[pcmuOf("utt_h08_01")] = { ...passed, paraformer: 7 };
  });
  const spoke = await speakAll(t, { audioRoot });
  assert.deepEqual(
    READY.filter((id) => !spoke.includes(id)),
    ["VA-H06", "VA-H07", "VA-H11"],
  );
});

test("H11 plays only the queued request, original callback and bound confirmation", async (t) => {
  const plan = await published.prepare("VA-H11");
  assert.deepEqual(plan.missing, []);
  const caller = observedUa(t, published);
  const h = await harness(t, "VA-H11", { plan, caller });
  const roles = ["requestHandoff", "requestCallback", "confirmCallback"];
  await h.session();
  await h.callsAgent();
  assert.deepEqual(h.roles(), roles.slice(0, 1));
  await h.heard("VA-H11/requestCallback");
  assert.deepEqual(h.roles(), roles.slice(0, 2));
  await h.readback("p1");
  const { reason, commands } = await h.ends(0);
  assert.equal(reason, "triggers_complete");
  assert.deepEqual(
    commands.map((c) => c.role),
    roles,
  );
  const { code, sent, stderr } = await caller.left();
  assert.deepEqual([code, stderr, h.ua.dialed, sent.length], [0, "", 1, 3]);
  assert.deepEqual(
    h.ua.played,
    plan.turns.map((turn) => turn.pcmu_sha256),
  );
  assert.equal(sent[1].samples, 266 * PACKET_BYTES);
});

test("H11 refuses the whole call if either recogniser, source or recording fails", async (t) => {
  for (const [field, property, reason] of [
    ["listening", "paraformer", "clip_not_recognisable"],
    ["listening", "sense_voice", "clip_not_recognisable"],
    ["text_sha256", null, "clip_text_mismatch"],
    ["wav", "sha256", "clip_hash_mismatch"],
    ["pcmu", "sha256", "clip_hash_mismatch"],
    [null, null, "clip_missing"],
  ]) {
    const audioRoot = ownCopy(t, (own) => {
      const clip = own.clips.find((c) => c.turn === "utt_h10_01");
      if (!field) own.clips = own.clips.filter((c) => c !== clip);
      else if (!property) clip[field] = "0".repeat(64);
      else clip[field][property] = field === "listening" ? 7 : "0".repeat(64);
    });
    const library = await loadTriggers({ env: {}, audioRoot });
    const plan = await library.prepare("VA-H11");
    assert.deepEqual(plan.missing, [
      { case_id: "VA-H11", role: "requestCallback", reason },
    ]);
    const h = await harness(t, "VA-H11", { plan });
    const result = await h.ends(0);
    assert.deepEqual(
      [result.reason, h.ua.dialed, result.commands],
      ["missing_material", 0, []],
    );
  }
});

test("H06 does not dial when only its second sentence is missing", async (t) => {
  const digest = ({ corpus }) => turnIn(corpus, "utt_h05_01").transcoded.sha256;
  for (const [reason, alter] of [
    [undefined, () => {}],
    [
      "clip_missing",
      ({ corpus }) => (corpus.utterances = [turnIn(corpus, "utt_h08_01")]),
    ],
    [
      "clip_not_measured",
      (files) => delete files.own.corpus_listening[digest(files)],
    ],
    [
      "clip_not_recognisable",
      (files) => (files.own.corpus_listening[digest(files)].sense_voice = 7),
    ],
  ]) {
    const library = await loadTriggers({ ...realCopy(t, alter), env: {} });
    const plan = await library.prepare("VA-H06");
    const h = await harness(t, "VA-H06", { plan });
    if (reason) {
      const result = await h.ends(0);
      assert.deepEqual(result.gaps, [
        { case_id: "VA-H06", role: "withdrawHandoff", reason },
      ]);
      assert.equal(result.reason, "missing_material");
    } else h.controller.abort();
    assert.equal(h.ua.dialed, reason ? 0 : 1, reason);
    // H07 needs the first sentence only.
    assert.deepEqual((await library.prepare("VA-H07")).missing, []);
  }
});

test("an approval alone does not send a controlled case to a real provider", async (t) => {
  for (const id of CONTROLLED) {
    // Approved words with recordings of them that nobody has listened to.
    const plan = await (await loadTriggers(standInGrant(t, id))).prepare(id);
    const h = await harness(t, id, { plan });
    const { reason, gaps } = await h.ends(0);
    assert.equal(reason, "missing_material");
    assert.deepEqual(
      gaps.map((gap) => [gap.role, gap.reason]),
      [
        ["first", "clip_not_measured"],
        ["followUp", "clip_not_measured"],
      ],
    );
    assert.equal(h.ua.dialed, 0);
  }
});

const WITHDRAW = "VA-H06/withdrawHandoff";
/** The transfer of this call: the tool, then the reservation of a seat. */
const transfers = (h) => h.callsAgent();
const asksToWithdraw = (h) => h.heard(WITHDRAW);
const reserves = (h, session, handoffId = "handoff-1") =>
  h.api(
    `sessions/${session}/pbx-handoff-reservation`,
    {},
    {
      reservation: {
        handoffId,
        agentId: "agent-1",
        expectedBridgeAttempt: 1,
        leaseEpoch: 1,
      },
    },
  );
const requestsAgent = (h, more) =>
  h.tool("request_handoff", {}, { handoff_ref: "handoff-1" }, more);
/** What the call source reports of a transfer, for whichever call. */
const reported = (h, callIdHash) =>
  h.passes({
    type: "handoff_requested",
    callIdHash,
    attemptIdHash: "handoff_attempt#handoff-1/1",
    queueIdHash: "queue#queue-1",
    leaseIdHash: "lease#handoff-1/1/1",
    ownerIdHash: "owner#agent-1",
    deadlineMs: h.clock.now() + 20_000,
  });

for (const [name, script, clips, reason = "event_timeout"] of [
  ["the transfer, then the question", [transfers, asksToWithdraw], 2],
  // Both are there, and the question is still the last word.
  ["the question, then the transfer", [asksToWithdraw, transfers], 2],
  ["no transfer", [asksToWithdraw], 1],
  ["no question", [transfers], 1],
  ["a transfer without a seat", [requestsAgent, asksToWithdraw], 1],
  [
    "a transfer that was denied",
    [
      (h) => requestsAgent(h, { outcome: "denied", status: 403 }),
      (h) => h.claimed(),
      asksToWithdraw,
    ],
    1,
  ],
  [
    "the seat before the transfer was requested",
    [(h) => h.claimed(), requestsAgent, asksToWithdraw],
    1,
  ],
  [
    "the seat of another transfer",
    [requestsAgent, (h) => reserves(h, SESSION, "handoff-2"), asksToWithdraw],
    1,
  ],
  [
    "the seat in another session",
    [requestsAgent, (h) => reserves(h, "voice-session-2"), asksToWithdraw],
    1,
  ],
  [
    "the transfer of this very call",
    [(h) => reported(h, h.line.callIdHash), asksToWithdraw],
    2,
  ],
  [
    "the same transfer of another call",
    [(h) => reported(h, "call#other"), asksToWithdraw],
    1,
  ],
  [
    "a question that the assistant moved on from",
    [asksToWithdraw, (h) => h.heard(null), transfers],
    1,
  ],
  ["a reply that nobody could place", [transfers, (h) => h.heard(null)], 1],
  [
    "the question of another case",
    [transfers, (h) => h.heard("VA-H11/requestCallback")],
    1,
    "unavailable_branch",
  ],
  [
    "a readback instead of the question",
    [transfers, (h) => h.readback("p1")],
    1,
    "unexpected_readback",
  ],
  [
    "the end of the call before the question",
    [transfers, (h) => h.uaFrame("ended", { status: 200 }), asksToWithdraw],
    1,
    "call_ended",
  ],
])
  test(`H06 withdraws only a transfer of this call that it was asked about: ${name}`, async (t) => {
    const plan = await published.prepare("VA-H06");
    assert.deepEqual(plan.missing, []);
    const caller = observedUa(t, published);
    const h = await harness(t, "VA-H06", { plan, caller });
    await h.session();
    for (const act of script) await act(h);
    const result = await h.ends();
    assert.equal(result.reason, clips === 2 ? "triggers_complete" : reason);
    const { sent, code } = await caller.left();
    assert.equal(code, 0);
    assert.deepEqual(
      sent.map(({ sha256: digest }) => digest),
      plan.turns.slice(0, clips).map(({ pcmu_sha256 }) => pcmu_sha256),
    );
    assert.deepEqual(
      result.commands.map(({ role }) => role),
      ["requestHandoff", "withdrawHandoff"].slice(0, clips),
    );
  });

test("a greeting that already asks H06's question is no reply to its request", async (t) => {
  const plan = await published.prepare("VA-H06");
  assert.deepEqual(plan.missing, []);
  const h = await harness(t, "VA-H06", { plan });
  await h.session(() => {
    h.uaFrame("speech_started", { id: 70 });
    h.step();
  });
  await transfers(h);
  h.uaFrame("speech_ended", { id: 70, audio: { sha256: "g", asks: WITHDRAW } });
  await settle();
  assert.equal((await h.ends()).reason, "event_timeout");
  assert.equal(h.ua.played.length, 1);
});

const changes = {
  "other sound of the same length": (path) => {
    const bytes = readFileSync(path);
    bytes[bytes.length >> 1] ^= 1;
    writeFileSync(path, bytes);
  },
  "cut by one packet": (path) =>
    writeFileSync(path, readFileSync(path).subarray(0, -PACKET_BYTES)),
  gone: (path) => unlinkSync(path),
};

test("a real recording that changed before the run is not dialed", async (t) => {
  for (const [name, change] of Object.entries(changes)) {
    // One of this module stops its own row.
    const library = await loadTriggers({
      ...realCopy(t, ({ audio }) => change(join(audio, "a02.ulaw"))),
      env: {},
    });
    const plan = await library.prepare("VA-A02");
    const h = await harness(t, "VA-A02", { plan });
    const { reason, gaps } = await h.ends(0);
    assert.equal(reason, "missing_material", name);
    assert.equal(
      gaps[0].reason,
      name === "gone" ? "clip_missing" : "clip_hash_mismatch",
    );
    assert.equal(h.ua.dialed, 0);
    assert.deepEqual((await library.prepare("VA-A01")).missing, []);
    // One of the corpus stops everything, because the corpus is one release.
    await assert.rejects(
      loadTriggers({
        ...realCopy(t, ({ corpus, seeds }) =>
          change(join(seeds, turnIn(corpus, "utt_h05_01").transcoded.location)),
        ),
        env: {},
      }),
      name === "gone" ? /asset_unavailable/u : /asset_sha256_mismatch/u,
    );
  }
});

test("a real recording that changed after it was approved is not played", async (t) => {
  for (const [name, change] of Object.entries(changes))
    for (const turn of ["utt_h08_01", "utt_h05_01"]) {
      const roots = realCopy(t);
      const library = await loadTriggers({ ...roots, env: {} });
      const plan = await library.prepare("VA-H06");
      assert.deepEqual(plan.missing, []);
      const { location } = turnIn(
        manifestOf(roots.corpusRoot),
        turn,
      ).transcoded;
      change(fileURLToPath(new URL(location, roots.corpusRoot)));
      const caller = observedUa(t, library);
      const h = await harness(t, "VA-H06", { plan, caller });
      await h.session();
      const first = turn === "utt_h08_01";
      if (!first) await walkOn(h);
      // The UA refuses the file and is gone, which ends the call.
      const { sent, code, stderr } = await caller.left();
      assert.equal(code, 1, name);
      assert.match(
        stderr,
        name === "gone" ? /No such file/u : /does not match its SHA-256/u,
      );
      assert.deepEqual(
        sent.map(({ sha256: digest }) => digest),
        first ? [] : [plan.turns[0].pcmu_sha256],
        name,
      );
      await settle();
      if (first) await walkOn(h);
      const result = await h.ends(0);
      // The run knows what it asked for. Only the UA's own report of a clip, which
      // never comes here, makes it a played one: see countPlays above.
      assert.equal(
        result.reason,
        first ? "missing_event" : "triggers_complete",
      );
      assert.equal(result.commands.length, first ? 1 : 2);
    }
});

/** H06 from its first clip on. */
async function walkOn(h) {
  await transfers(h);
  await asksToWithdraw(h);
}
