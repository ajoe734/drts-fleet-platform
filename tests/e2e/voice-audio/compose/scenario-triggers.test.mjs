import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { digestBytes } from "../evidence/format.mjs";
import {
  loadTriggers,
  TIMEOUT_VARIANT,
  triggerRows,
} from "../scenario/audio-triggers.mjs";
import {
  EXTERNAL_OBSERVATIONS,
  HANGUP_BASES,
} from "../scenario/trigger-execution.mjs";
import {
  standInGrant,
  standInAudio,
} from "../scenario/trigger-audio/stand-ins.mjs";
import { formalReply } from "../scenario/formal-wire.mjs";
import {
  auditScenario,
  checkTriggerPlayback,
  createScenarioCall,
  loadScenarioTriggers,
  prepareScenario,
  reservedSeat,
  scenarioGaps,
  triggerApi,
  triggerClips,
  triggerObservations,
} from "./scenario-triggers.mjs";

const library = await loadScenarioTriggers({
  candidateSha: "a".repeat(40),
  env: {},
});
const missing = {
  "VA-H09": { request: "clip_not_recognisable" },
  "VA-R03": { main: "clip_missing" },
  "VA-R06": { requestFirst: "clip_missing", requestSecond: "clip_missing" },
  "VA-R09": { request: "clip_not_recognisable" },
  "VA-S05": { request: "clip_not_recognisable" },
  [TIMEOUT_VARIANT]: { request: "clip_not_recognisable" },
};
for (const id of ["VA-C07", "VA-G08", "VA-G11"])
  missing[id] = {
    first: "authorization_required",
    followUp: "authorization_required",
  };

test("the authoritative map leaves 70 cases alone, including the D1 reference of the independent variant", async () => {
  const map = loadCaseMap();
  assert.deepEqual(library.rows, triggerRows(map));
  const regular = map.cases.filter(
    (c) => !library.rows.some((r) => r.id === c.case_id),
  );
  assert.equal(regular.length, 70);
  const original = regular.find((c) => c.case_id === "VA-R04");
  assert.ok(
    original.required_evidence_levels.every((level) => level.startsWith("D1")),
  );
  await assert.rejects(
    prepareScenario({ id: original.case_id, library }),
    /unknown_trigger_row/u,
  );
  const available = [];
  let ua = 0;
  for (const { id } of library.rows) {
    const ctx = await prepareScenario({ library, id });
    const { trace } = ctx;
    assert.equal(trace.formal_status, "not_run");
    assert.ok(trace.probes.every((p) => p.status === "not_run"));
    assert.equal(trace.transport_only, false);
    if (id === "VA-R09")
      assert.equal(trace.hangupBasis, HANGUP_BASES.COMMITTED);
    if (id === TIMEOUT_VARIANT) {
      assert.equal(trace.reference_case_id, original.case_id);
      assert.equal(trace.kind, "variant");
      assert.equal(ctx.plan.ending, "lost_reply");
    }
    if (id === "VA-H11") {
      assert.deepEqual(ctx.plan.missing, []);
      assert.equal(trace.reason, "missing_observation");
      assert.deepEqual(
        trace.gaps.map((g) => g.observation),
        [
          "reservation",
          "originalContact",
          "armedReadback",
          "raceBarrier",
          "callbackReceipt",
          "pairedRecording",
        ],
      );
      assert.throws(
        () => createScenarioCall(ctx, { makeUa: () => ua++ }),
        /trigger_not_ready/u,
      );
      assert.equal(trace.dialed, false);
    }
    if (!missing[id]) {
      available.push(id);
      continue;
    }
    assert.equal(trace.reason, "missing_material");
    assert.deepEqual(
      trace.gaps,
      Object.entries(missing[id]).map(([role, reason]) => ({
        case_id: id,
        role,
        reason,
      })),
    );
    assert.throws(
      () => createScenarioCall(ctx, { makeUa: () => ua++ }),
      /trigger_not_ready/u,
    );
    assert.equal(trace.dialed, false);
  }
  assert.equal(ua, 0);
  assert.deepEqual(available.sort(), [
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
    "VA-H06",
    "VA-H07",
    "VA-H11",
    "VA-R01",
  ]);
  assert.throws(() => scenarioGaps({}), /invalid_trigger_plan/u);
  const bypass = await library.prepare("VA-R09", { transportOnly: true });
  assert.throws(() => scenarioGaps(bypass), /invalid_trigger_plan/u);
});

test("the separate transcript can only come from the source of the recognised H11 confirmation", async () => {
  const { plan } = await prepareScenario({ library, id: "VA-H11" });
  const clips = triggerClips(plan, library.playbackAssets);
  assert.deepEqual(
    clips.map((clip) => clip.text),
    [undefined, undefined, "好，確認。"],
  );
  assert.equal(digestBytes(clips[2].text), plan.turns[2].text_sha256);
  const { createRecogniser } =
    await import("../faults/isolated/provider-peer.mjs");
  const recognise = createRecogniser(clips);
  assert.equal(recognise(clips[1].ulaw).text, undefined);
  assert.equal(recognise(clips[2].ulaw).text, clips[2].text);
  assert.equal(recognise(Buffer.alloc(8000, 255)).text, undefined);
});

test("H11 names each absent observation and checks again before opening a UA", async () => {
  const id = "VA-H11";
  const { trace } = await prepareScenario({ library, id });
  for (const missing of trace.gaps) {
    const callback = Object.fromEntries(
      trace.gaps.map(({ observation }) => [observation, () => {}]),
    );
    const ready = await prepareScenario({ library, id, callback });
    assert.deepEqual(ready.trace.gaps, []);
    delete callback[missing.observation];
    const refused = await prepareScenario({ library, id, callback });
    assert.deepEqual(refused.trace.gaps, [missing]);
    for (const ctx of [ready, refused]) {
      assert.throws(
        () => createScenarioCall(ctx, { makeUa: () => assert.fail("dial") }),
        /trigger_not_ready/u,
      );
      assert.equal(ctx.trace.dialed, false);
    }
  }
});

test("a missing handoff recording clock refuses both seat winners before opening a UA", async () => {
  const id = "VA-H11";
  const { trace } = await prepareScenario({ library, id });
  const observers = Object.fromEntries(
    trace.gaps.map((g) => [g.observation, () => {}]),
  );
  for (const race of ["agent_first", "withdrawal_failed"]) {
    const callback = { ...observers, race, handoffRecordingClock: true };
    const ready = await prepareScenario({ library, id, callback });
    assert.deepEqual(ready.trace.gaps, []);
    callback.handoffRecordingClock = false;
    const refused = await prepareScenario({ library, id, callback });
    assert.deepEqual(refused.trace.gaps, [
      {
        case_id: id,
        role: "confirmCallback",
        reason: "missing_observation",
        observation: "handoffRecordingClock",
      },
    ]);
    for (const ctx of [ready, refused]) {
      assert.throws(
        () => createScenarioCall(ctx, { makeUa: () => assert.fail("dial") }),
        /trigger_not_ready/u,
      );
      assert.equal(ctx.trace.dialed, false);
    }
  }
  const callback = {
    ...observers,
    race: "callback_first",
    handoffRecordingClock: false,
  };
  assert.deepEqual(
    (await prepareScenario({ library, id, callback })).trace.gaps,
    [],
  );
});

test("grant and observations are independently required, checked again before dialing", async (t) => {
  for (const id of ["VA-C07", "VA-G08", "VA-G11"]) {
    const grant = standInGrant(t, id);
    for (const clip of grant.grantedClips.clips)
      clip.listening = fixtureListening;
    const loaded = await loadScenarioTriggers({ ...grant, grantCases: [id] });
    const ctx = await prepareScenario({ library: loaded, id });
    if (id === "VA-G08") {
      assert.deepEqual(ctx.trace.gaps, [
        {
          case_id: id,
          role: "followUp",
          reason: "missing_observation",
          observation: "geo_candidates_expired",
        },
      ]);
      assert.throws(() => createScenarioCall(ctx, {}), /trigger_not_ready/u);
    } else {
      assert.deepEqual(ctx.trace.gaps, []);
      let dials = 0;
      const dialog = createScenarioCall(ctx, {
        signal: new AbortController().signal,
        makeUa: () => ({ dial: () => dials++ }),
      });
      grant.env.D2_PREPARED_GRANT_BASE64 = "";
      await assert.rejects(dialog.start().done, /trigger_clip_unavailable/u);
      assert.equal(dials, 0);
    }
    const wrong = await loadScenarioTriggers({
      ...grant,
      candidateSha: "0".repeat(40),
    });
    assert.ok(
      (await wrong.prepare(id)).missing.every(
        (g) => g.reason === "authorization_required",
      ),
    );
  }
});

// Only these unit tests supply a listening fixture. Never used by the VM
// runner. The stock B01 request must never reach a phone in this revision.
const fixtureListening = { paraformer: 11, sense_voice: 11, paddings: 11 };
async function fixtureLibrary(t) {
  const request = (await library.prepare("VA-R09")).turns;
  return loadTriggers({
    env: {},
    audioRoot: standInAudio(t, (manifest) => {
      for (const c of manifest.clips) c.listening = fixtureListening;
      manifest.corpus_listening = Object.fromEntries(
        request.map((c) => [c.pcmu_sha256, fixtureListening]),
      );
    }),
  });
}

const apiRoot = "http://127.0.0.1/api/callcenter/voice/";
const connection = digestBytes("connection");
const settle = () => new Promise(setImmediate);
async function phone(id, options = {}) {
  let ms = 5;
  const alarms = new Set();
  const clock = {
    now: () => ms,
    at(at, wake) {
      const item = { at, wake };
      alarms.add(item);
      return () => alarms.delete(item);
    },
  };
  const step = (amount = 5) => {
    ms += amount;
    for (const item of [...alarms])
      if (item.at <= ms) {
        alarms.delete(item);
        item.wake();
      }
  };
  const ctx = await prepareScenario({
    library: options.library ?? library,
    id,
    clock,
    feeds: options.feeds,
  });
  const controller = new AbortController();
  const sent = [];
  let frame,
    hangups = 0,
    wire = 0;
  const dialog = createScenarioCall(ctx, {
    signal: controller.signal,
    timeoutMs: 5000,
    expectedSession: options.expectedSession,
    handoff: { queueId: "queue", ringTimeoutMs: 20000 },
    makeUa({ onFrame, playbackAssets }) {
      assert.deepEqual(playbackAssets, ctx.library.playbackAssets);
      frame = (type, fields = {}) => onFrame({ type, atMs: ms, ...fields });
      return {
        dial(callId) {
          assert.equal(callId, ctx.callId);
        },
        play(media) {
          sent.push(media.transcoded_sha256);
        },
        hangup() {
          hangups++;
        },
      };
    },
    judge: options.judge ?? (({ key }) => key),
    readReceipt: async ({ operationRef }) => ({
      operationRef,
      receiptId: "receipt",
    }),
  });
  const { line } = dialog;
  const trigger = dialog.start();
  const api = (path, body, result) =>
    line.observeFetch(async () => formalReply(result))(apiRoot + path, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const request = (name, args) => {
    const providerCallId = String(++wire);
    line.observeProvider({
      event_type: "arguments_complete",
      provider: "openai",
      connection_sha256: connection,
      call_id_sha256: digestBytes(providerCallId),
      tool_name: name,
    });
    return {
      toolCall: { name, args },
      trustedContext: {
        voiceSessionId: "s",
        providerCallId,
        providerConnectionGeneration: 1,
      },
    };
  };
  const tool = (name, args, data) =>
    api("sessions/s/tool-executions", request(name, args), {
      tool: name,
      outcome: "ok",
      data,
    });
  const ari = (type, fields) =>
    line.observeAri(JSON.stringify({ type, ...fields }));
  const played = () => {
    const startedAtMs = ms;
    step();
    frame("played", { startedAtMs, sha256: sent.at(-1) });
  };
  return {
    ctx,
    step,
    controller,
    trigger,
    dialog,
    alarms,
    sent,
    frame,
    ari,
    api,
    tool,
    request,
    played,
    hangups: () => hangups,
    async admit() {
      frame("calling", { callId: ctx.callId });
      const channel = { id: "channel", protocol_id: ctx.callId };
      ari("StasisStart", { channel });
      frame("answered", { status: 200 });
      ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge" } });
      frame("rtp", { direction: "ua_to_pbx_rtp" });
      await api(
        "pbx/admissions",
        { providerCallId: channel.id },
        { sessionId: "s" },
      );
      assert.deepEqual(sent, []);
      line.observeProvider({
        event_type: "provider_connected",
        provider: "openai",
        connection_sha256: connection,
      });
      played();
    },
    async prompt(key, startedAtMs = ms) {
      frame("speech_started", { id: ++wire, atMs: startedAtMs });
      step();
      frame("speech_ended", { id: wire, audio: { key } });
      await settle();
    },
    async reserve() {
      await tool("request_handoff", {}, { handoff_ref: "h" });
      await api(
        "sessions/s/pbx-handoff-reservation",
        {},
        {
          reservation: {
            handoffId: "h",
            agentId: "operator",
            expectedBridgeAttempt: 1,
            leaseEpoch: 1,
          },
        },
      );
    },
    async readback(ref) {
      const previous = sent.length;
      await tool(
        "prepare_booking",
        {},
        {
          effect: "create_booking",
          proposal_ref: ref,
          operation_ref: "op-" + ref,
        },
      );
      await tool(
        "present_confirmation",
        { proposal_ref: ref },
        {
          proposal_ref: ref,
          proposal_version: 1,
          confirmation_id: ref,
          readback_playback_id: "play-" + ref,
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      );
      await this.prompt();
      await api(
        "sessions/s/confirmations/" + ref + "/readback-completed",
        {},
        { armed: true, playbackGeneration: wire },
      );
      if (sent.length > previous) played();
    },
  };
}

test("H06 waits for a reservation and matching heard role, and counts only UA completions", async () => {
  const h = await phone("VA-H06");
  await h.admit();
  await h.prompt("VA-H06/withdrawHandoff");
  assert.equal(h.sent.length, 1);
  await h.reserve();
  const result = await h.trigger.done;
  assert.deepEqual(
    h.sent,
    h.ctx.plan.turns.map((t) => t.pcmu_sha256),
  );
  assert.throws(() => h.dialog.played(result), /trigger_playback_incomplete/u);
  h.played();
  h.dialog.played(result);
  assert.equal(h.ctx.trace.plays.played, 2);
  assert.equal(h.alarms.size, 0);
  h.dialog.hangup();
  h.dialog.hangup();
  assert.equal(h.hangups(), 1);
});

test("H06 stops selecting turns after withdrawal, but still observes the cancelled queue, BYE and foreign channels", async () => {
  let judged = 0;
  const h = await phone("VA-H06", {
    judge: ({ key }) => {
      judged++;
      if (!key) throw Error("the post-cancellation response is not a question");
      return key;
    },
  });
  await h.admit();
  await h.reserve();
  await h.prompt("VA-H06/withdrawHandoff");
  const result = await h.trigger.done;
  h.played();
  await h.tool(
    "cancel_handoff",
    { handoff_ref: "h" },
    { handoff_ref: "h", status: "cancelled" },
  );
  await h.prompt();
  h.frame("ended", { status: 200 });
  assert.equal(judged, 1);
  h.dialog.played(result);
  assert.deepEqual(
    h.ctx.trace.events.slice(-2).map((e) => e.type),
    ["handoff_withdrawn", "sip_bye"],
  );
  assert.equal(h.sent.length, 2);
  h.ari("StasisStart", { channel: { id: "other", protocol_id: "other" } });
  assert.throws(() => h.dialog.healthy(), /trigger_source_error/u);
});

test("H07 requests only one turn, a different call cannot complete it", async () => {
  const h = await phone("VA-H07");
  await h.admit();
  h.dialog.played(await h.trigger.done);
  assert.equal(h.ctx.trace.plays.played, 1);
  h.frame("played", { callId: "wrong", startedAtMs: 1, sha256: h.sent[0] });
  assert.throws(() => h.dialog.played({}), /trigger_source_error/u);
});

for (const [condition, reason] of [
  ["timeout", "event_timeout"],
  ["cancel", "cancelled"],
  ["ua", "source_error"],
  ["prompt", "source_error"],
  ["ari", "source_error"],
]) {
  test("H06 stops on " + condition, async () => {
    const h = await phone("VA-H06");
    await h.admit();
    if (condition === "timeout") h.step(5000);
    if (condition === "cancel") h.controller.abort();
    if (condition === "ua") h.frame("rtp", { callId: "foreign" });
    if (condition === "ari") h.dialog.line.observeAri("broken");
    if (condition === "prompt") {
      await h.reserve();
      await h.prompt("VA-H11/requestCallback");
    }
    assert.equal((await h.trigger.done).reason, reason);
    assert.equal(h.alarms.size, 0);
    assert.equal(h.sent.length, 1);
  });
}

test("foreign ARI call makes the source unusable even if it later sees the expected H06 prompt", async () => {
  const h = await phone("VA-H06");
  await h.admit();
  h.ari("StasisStart", { channel: { id: "other", protocol_id: "other" } });
  await h.reserve();
  const stopped = assert.rejects(h.trigger.done, /trigger_source_error/u);
  await h.prompt("VA-H06/withdrawHandoff");
  await stopped;
  assert.equal(h.sent.length, 1);
});

function external() {
  const listeners = new Map();
  const feeds = Object.fromEntries(
    EXTERNAL_OBSERVATIONS.map((type) => [
      type,
      (listener) => {
        listeners.set(type, listener);
        return () => listeners.delete(type);
      },
    ]),
  );
  return { feeds, listeners };
}

test("a different database session cannot release the first clip", async () => {
  const h = await phone("VA-H06", {
    expectedSession: () => digestBytes("unrelated"),
  });
  const stopped = assert.rejects(h.trigger.done, /foreign_trigger_command/u);
  await h.admit();
  await stopped;
  assert.deepEqual(h.sent, []);
});

test("a synchronous feed error releases subscriptions before any call is placed", async (t) => {
  const fixture = await fixtureLibrary(t);
  const { feeds, listeners } = external();
  let released = 0;
  feeds.proposal_expiry_staged = ({ error }) => {
    error();
    return () => released++;
  };
  const h = await phone("VA-R06", { library: fixture, feeds });
  assert.equal((await h.trigger.done).reason, "source_error");
  assert.equal(released, 1);
  assert.equal(listeners.size, 0);
  assert.equal(h.ctx.trace.dialed, false);
  assert.equal(h.alarms.size, 0);
});

test("all six observations require the declared source and exact call, with no rewriting of event time", () => {
  const { feeds, listeners } = external();
  const messages = [];
  const source = triggerObservations(
    { turns: [{ after: EXTERNAL_OBSERVATIONS }] },
    "this",
    feeds,
  );
  for (const type of EXTERNAL_OBSERVATIONS) {
    for (const wrong of [{ callIdHash: "other" }, { type: "another" }]) {
      const off = source.subscribe({
        event: (msg) => messages.push(msg),
        error: () => messages.push("failed"),
      });
      const sent = { type, callIdHash: "this", atMs: 11, generation: 2 };
      listeners.get(type).event(sent);
      assert.deepEqual(messages.pop(), sent);
      listeners.get(type).event({ ...sent, ...wrong });
      assert.equal(messages.pop(), "failed");
      assert.equal(listeners.size, 0);
      off();
    }
  }
  assert.equal(listeners.size, 0);
});

test("R06 waits for current generation recovery and a new prompt, then unsubscribes on source error", async (t) => {
  const fixture = await fixtureLibrary(t);
  const unobserved = await prepareScenario({ library: fixture, id: "VA-R06" });
  assert.equal(unobserved.trace.reason, "missing_observation");
  assert.throws(() => createScenarioCall(unobserved, {}), /trigger_not_ready/u);
  const { feeds, listeners } = external();
  const h = await phone("VA-R06", { library: fixture, feeds });
  const sees = (type, generation, more) =>
    listeners.get(type).event({
      type,
      generation,
      callIdHash: h.ctx.callIdHash,
      atMs: h.ctx.clock.now(),
      ...more,
    });
  await h.admit();
  await h.readback("one");
  await h.tool(
    "respond_to_confirmation",
    { decision: "confirm", proposal_ref: "one" },
    { operation_ref: "op-one", receipt_status: "succeeded" },
  );
  await h.prompt("VA-R06/requestSecond");
  h.played();
  await h.readback("two");
  const stage = listeners.get("proposal_expiry_staged");
  assert.equal(stage.caseId, "VA-R06");
  assert.equal(stage.clock, h.ctx.clock);
  assert.equal(stage.callIdHash, h.ctx.callIdHash);
  sees("proposal_expiry_staged", 1, {
    proposalIdHash: stage.proposalHash("two"),
  });
  h.played();
  assert.equal(h.sent.length, 4);
  h.step();
  sees("provider_disconnected", 1);
  const stale = h.ctx.clock.now();
  h.step();
  sees("session_reconnected", 2);
  sees("snapshot_loaded", 1);
  await h.prompt("VA-R06/resumeAfterReconnect", stale);
  sees("snapshot_loaded", 2);
  assert.equal(h.sent.length, 4);
  await h.prompt("VA-R06/resumeAfterReconnect");
  assert.equal(h.sent.length, 5);
  listeners.get("provider_disconnected").error();
  const result = await h.trigger.done;
  assert.equal(result.reason, "source_error");
  assert.ok(result.rejections.some((r) => r.code === "stale_generation"));
  assert.equal(listeners.size, 0);
  assert.equal(h.alarms.size, 0);
});

function confirmation(h, changes = {}) {
  const stored = {
    sessionId: "s",
    receiptId: "receipt",
    receiptStatus: "succeeded",
    orderId: "order",
    operationRef: "op-first",
    proposalRef: "first",
    confirmationState: "consumed",
    carrierLegId: "leg",
    ...changes,
  };
  const data = {
    tool: "respond_to_confirmation",
    outcome: "ok",
    data: {
      operation_ref: "op-first",
      receipt_status: "succeeded",
      booking_ref: "order",
    },
  };
  const body = JSON.stringify(
    h.request(data.tool, { proposal_ref: "first", decision: "confirm" }),
  );
  const held = Promise.withResolvers();
  let responses = 0,
    failed = false;
  const api = triggerApi({
    context: h.ctx,
    line: h.dialog.line,
    healthy: h.dialog.healthy,
    trigger: h.trigger,
    readCall: async () => stored,
    wait: async (check, code) => {
      held.resolve();
      await settle();
      assert.ok(check(), code);
    },
    onFailure: () => {
      failed = true;
    },
    query: async () => ({
      rows: [
        {
          receipt: "1",
          confirmation: "1",
          audit: "1",
          startedAtMs: 10,
          orderCreatedAtMs: 11,
        },
      ],
    }),
  });
  const answer = () =>
    api.observe(
      apiRoot + "sessions/s/tool-executions",
      { method: "POST", body },
      async () => {
        if (responses++) data.data.idempotent_replay = true;
        return { statusCode: 200, body: Buffer.from(JSON.stringify({ data })) };
      },
    );
  return { api, answer, held, stored, failed: () => failed };
}

test("the proxy stops a foreign session or an unobserved tool before forwarding to the API", async () => {
  for (const foreign of [true, false]) {
    const h = await phone("VA-H06");
    await h.admit();
    const { api, failed } = confirmation(h);
    const tool = h.request("request_handoff", {});
    if (!foreign) tool.trustedContext.providerCallId = "no matching wire event";
    let sent = false;
    await assert.rejects(
      api.observe(
        apiRoot + "sessions/" + (foreign ? "other" : "s") + "/tool-executions",
        { method: "POST", body: JSON.stringify(tool) },
        async () => {
          sent = true;
        },
      ),
      /trigger_source_error/u,
    );
    assert.equal(sent, false);
    assert.equal(failed(), true);
    h.controller.abort();
    await h.trigger.done;
    assert.equal(h.sent.length, 1);
  }
});

test("a reply refused by the API's rate limit is reported as such, never as a product result", async () => {
  const h = await phone("VA-H06");
  await h.admit();
  const { api, failed } = confirmation(h);
  await assert.rejects(
    api.observe(
      apiRoot + "sessions/s",
      { method: "GET", body: "" },
      async () => ({ statusCode: 429, body: Buffer.from("{}") }),
    ),
    { code: "trigger_api_rate_limited" },
  );
  assert.equal(failed(), true);
  h.controller.abort();
  await h.trigger.done;
});

test("R09 observer holds the matching commit until BYE, requires the archive and permits one replay", async (t) => {
  const h = await phone("VA-R09", { library: await fixtureLibrary(t) });
  await h.admit();
  await h.readback("first");
  const { api, answer, held, stored } = confirmation(h);
  const pending = answer();
  await held.promise;
  assert.equal(h.hangups(), 1);
  h.step();
  h.frame("ended", { status: 200 });
  await pending;
  const result = await h.trigger.done;
  h.dialog.played(result);
  assert.equal(h.ctx.trace.responseHeldThroughBye, true);
  assert.equal(result.ending.basis, "committed_unannounced");
  const readers = {
    readCall: async () => stored,
    readCarrier: async () => ({ legId: "leg", endedAtMs: 50 }),
    readMediaStop: async () => ({
      lastCallerMs: 48,
      lastAssistantMs: 47,
      byeMs: 50,
    }),
    replay: api.replay,
    readEffects: async () => ({
      orders: 1,
      receipts: 1,
      confirmations: 1,
      dispatches: 1,
    }),
    readRecording: async () => ({
      callIdHash: h.ctx.callIdHash,
      archived: true,
    }),
    readFollowUp: async () => ({
      operationIdHash: result.ending.operationIdHash,
      saved: true,
    }),
  };
  await auditScenario(h.ctx, result, readers);
  assert.equal(h.ctx.trace.audit.formal_status, "not_run");
  assert.equal(h.ctx.trace.audit.checks.recording_archived.status, "observed");
  await assert.rejects(api.replay(), /no_trigger_replay/u);
  for (const readRecording of [
    undefined,
    async () => ({ archived: true, callIdHash: "wrong" }),
  ]) {
    await assert.rejects(
      auditScenario(h.ctx, result, {
        ...readers,
        readRecording,
        replay: async () => ({
          outcome: "idempotent_replay",
          orderId: "order",
        }),
      }),
      /trigger_audit_incomplete/u,
    );
    assert.notEqual(
      h.ctx.trace.audit.checks.recording_archived.status,
      "observed",
    );
  }
});

test("a foreign or pending receipt cannot release the R09 hangup", async (t) => {
  const fixture = await fixtureLibrary(t);
  for (const change of [
    { sessionId: "another" },
    { proposalRef: "another" },
    { receiptStatus: "pending" },
    { operationRef: "old" },
    { orderId: null },
  ]) {
    const h = await phone("VA-R09", { library: fixture });
    await h.admit();
    await h.readback("first");
    const c = confirmation(h, change);
    await assert.rejects(c.answer(), /unbound_trigger_receipt/u);
    assert.equal(c.failed(), true);
    assert.equal(h.hangups(), 0);
    h.controller.abort();
    assert.notEqual((await h.trigger.done).reason, "triggers_complete");
  }
});

test("only the independent variant can lose a committed reply and recover it through status", async (t) => {
  const h = await phone(TIMEOUT_VARIANT, { library: await fixtureLibrary(t) });
  await h.admit();
  await h.readback("first");
  const c = confirmation(h);
  await assert.rejects(c.answer(), /committed_reply_lost/u);
  assert.equal(c.failed(), false);
  assert.equal(h.hangups(), 0);
  h.step();
  await h.tool(
    "get_operation_status",
    { operation_ref: "op-first" },
    { operation_ref: "op-first", status: "succeeded" },
  );
  const r = await h.trigger.done;
  assert.equal(r.reason, "triggers_complete");
  assert.equal(r.ending.type, "lost_reply");
  assert.equal(r.ending.receiptIdHash, r.ending.committedReceiptIdHash);
});

test("isolated acceptance rejects a spliced H06 attempt, different session, swapped clip or late withdrawal", async () => {
  const h = await phone("VA-H06");
  await h.admit();
  await h.reserve();
  await h.prompt("VA-H06/withdrawHandoff");
  h.played();
  await h.tool(
    "cancel_handoff",
    { handoff_ref: "h" },
    { handoff_ref: "h", status: "cancelled" },
  );
  h.step();
  h.frame("ended", { status: 200 });
  const result = await h.trigger.done;
  h.dialog.played(result);
  const { trace, plan } = h.ctx;
  const request = trace.events.find((e) => e.type === "handoff_requested");
  const withdrawal = trace.events.find((e) => e.type === "handoff_withdrawn");
  Object.assign(trace, {
    reason: result.reason,
    released: true,
    sessionIdHash: trace.commands[0].sessionIdHash,
    channel: digestBytes("ch"),
    seatChannel: digestBytes("operator"),
    recording: { manifestSha256: digestBytes("archive") },
    bridge: digestBytes("br"),
    consent: { digit: "1" },
    prompt: digestBytes("prompt"),
    transfer: {
      ringing: true,
      queue: "cancelled",
      attempt: request.attemptIdHash,
      lease: digestBytes("lease"),
      withdrawn: withdrawal.atMs,
    },
  });
  checkTriggerPlayback(plan, trace);
  for (const change of [
    (t) => (t.transfer.attempt = digestBytes("a different transfer")),
    (t) => (t.seatChannel = t.channel),
    (t) => (t.recording = undefined),
    (t) => (t.commands[1].sessionIdHash = digestBytes("a different session")),
    (t) => t.plays.clips.reverse(),
    (t) => t.transfer.withdrawn++,
    (t) => (t.commands[1].atMs = request.atMs - 1),
    (t) => t.events.pop(),
    (t) => (t.released = false),
  ]) {
    const corrupt = structuredClone(trace);
    change(corrupt);
    assert.throws(
      () => checkTriggerPlayback(plan, corrupt),
      /trigger_(playback|transfer)_mismatch/u,
    );
  }
});

test("a call is complete only once its own recording is sealed", async () => {
  const h = await phone("VA-A01");
  await h.admit();
  h.step();
  h.frame("ended", { status: 200 });
  const result = await h.trigger.done;
  h.dialog.played(result);
  const { trace, plan } = h.ctx;
  Object.assign(trace, {
    reason: result.reason,
    released: true,
    sessionIdHash: trace.commands[0].sessionIdHash,
    channel: digestBytes("ch"),
    bridge: digestBytes("br"),
    consent: { digit: "1" },
    recording: { manifestSha256: digestBytes("archive") },
  });
  checkTriggerPlayback(plan, trace);
  for (const recording of [undefined, {}, { manifestSha256: "archive" }])
    assert.throws(
      () => checkTriggerPlayback(plan, { ...trace, recording }),
      /trigger_unsealed_recording/u,
    );
});

test("only the operator channel reserved for this caller can be separated from inbound ARI events", () => {
  const event = {
    type: "StasisStart",
    args: ["drts-handoff", "s", "seat"],
    channel: { id: "seat", name: "PJSIP/local-000000af" },
  };
  const reservation = {
    voice_session_id: "s",
    carrier_channel_id: "carrier",
    agent_id: "agent",
    endpoint_name: "local",
    agent_channel_id: "seat",
  };
  const bound = (message, seat) =>
    reservedSeat(
      message,
      seat,
      { voiceSessionId: "s" },
      { agentEndpoint: "local", agentId: "agent" },
      "carrier",
    );
  assert.equal(bound(event, reservation), true);
  assert.equal(bound({ ...event, args: [] }, reservation), false);
  for (const key of Object.keys(reservation)) {
    assert.throws(
      () => bound(event, { ...reservation, [key]: "other" }),
      /foreign_trigger_seat/u,
    );
  }
  assert.throws(
    () =>
      bound({ ...event, args: ["drts-handoff", "other", "seat"] }, reservation),
    /foreign_trigger_seat/u,
  );
  assert.throws(() => bound(event, undefined), /foreign_trigger_seat/u);
});
