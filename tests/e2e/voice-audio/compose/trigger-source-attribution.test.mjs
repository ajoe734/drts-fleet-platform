// Offline regression tests for de-identified Voice API trigger source
// attribution at the createScenarioCall / triggerApi observation boundary.
// Uses observeBookingApi({ inline: true }) with a synthetic 127.0.0.1 fetch
// mock: zero sockets, zero network, zero real SIP, zero passenger data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { discoverOfflineFiles } from "../ci/discovery.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { loadTriggers } from "../scenario/audio-triggers.mjs";
import { formalReply } from "../scenario/formal-wire.mjs";
import { standInAudio } from "../scenario/trigger-audio/stand-ins.mjs";
import { observeBookingApi } from "./drive-call.mjs";
import {
  createScenarioCall,
  loadScenarioTriggers,
  prepareScenario,
  triggerApi,
} from "./scenario-triggers.mjs";
import {
  isToolExecutionRoute,
  VOICE_API_ADMISSION_STATES,
  VOICE_API_CALL_STAGES,
  VOICE_API_REQUEST_KINDS,
  VOICE_API_SOURCE_CATEGORIES,
} from "./trigger-source-attribution.mjs";

const candidateSha = "ab".repeat(20);
const previous = "sess-prev-sentinel-9817";
const current = "sess-curr-sentinel-4429";
const unrelated = "sess-other-sentinel-7731";
const secretPhone = "+886900112233";
const secretTranscript = "transcript-secret-phrase";
const secretErrorText = "upstream-raw-exception-detail";
const secretRouteSuffix = "private-route-segment-991";

function assertClosedVocabulary(source) {
  assert.ok(VOICE_API_SOURCE_CATEGORIES.includes(source.category));
  assert.ok(VOICE_API_REQUEST_KINDS.includes(source.requestKind));
  assert.ok(VOICE_API_CALL_STAGES.includes(source.stage));
  assert.equal(typeof source.carrierObserved, "boolean");
  assert.ok(VOICE_API_ADMISSION_STATES.includes(source.admissionState));
  assert.equal(typeof source.sameSessionVerifiable, "boolean");
  assert.ok(source.sameSession === null || typeof source.sameSession === "boolean");
  assert.ok(
    source.previousSessionMatch === null ||
      typeof source.previousSessionMatch === "boolean",
  );
  assert.ok(Number.isSafeInteger(source.ordinal) && source.ordinal >= 1);
  for (const field of [
    "atMs",
    "sinceLastEventMs",
    "sinceLastFrameMs",
    "sinceCarrierStasisMs",
  ]) {
    const value = source[field];
    assert.ok(
      value === null || (Number.isSafeInteger(value) && value >= 0),
      `invalid timing field ${field}: ${String(value)}`,
    );
  }
}

async function runScenario(t, config) {
  const {
    kind,
    requestPath = "events",
    requestBody = {},
    skipPriorPost = false,
    priorIncompleteAdmission = false,
    priorAdmissionFailure = false,
    targetSession,
    readCall,
  } = config;

  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  let forwarded = 0;
  let rejectionCount = 0;
  let played = 0;
  let holdOldResponse = false;
  let admissionFailure = false;
  let incompleteAdmission = false;
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();

  const proxy = await observeBookingApi({
    baseUrl: "http://127.0.0.1:1/api",
    port: 0,
    candidateSha,
    inline: true,
  });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const admission = new URL(url).pathname.endsWith("/pbx/admissions");
    const request = JSON.parse(Buffer.from(init.body).toString());
    if (!admission) forwarded++;
    if (
      (admission && kind === "pendingAdmission") ||
      (!admission && holdOldResponse)
    ) {
      started.resolve();
      await hold.promise;
    }
    if (admission && admissionFailure) {
      const reply = new Response(
        JSON.stringify({ error: { code: "UPSTREAM_FAIL", message: secretErrorText } }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
      reply.headers.set("x-drts-candidate-sha", candidateSha);
      return reply;
    }
    const reply = formalReply(
      admission
        ? {
            sessionId: incompleteAdmission
              ? undefined
              : request.providerCallId === "old-leg"
                ? previous
                : current,
          }
        : {},
    );
    reply.headers.set("x-drts-candidate-sha", candidateSha);
    return reply;
  });

  const sendRaw = (path, rawBody) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(rawBody),
    );
  const send = (path, body = {}) => sendRaw(path, JSON.stringify(body));
  const admit = (id) => send("pbx/admissions", { providerCallId: id });
  const post = (id, path = requestPath, body = requestBody) =>
    send("sessions/" + encodeURIComponent(id) + "/" + path, body);

  async function open(id, leg) {
    const controller = new AbortController();
    let now = 0;
    let frame;
    const clock = { now: () => now, at: () => () => {} };
    const ctx = await prepareScenario({ library, id, clock });
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      makeUa({ onFrame }) {
        frame = onFrame;
        return {
          dial() {},
          play() {
            played++;
          },
          hangup() {},
        };
      },
    });
    const trigger = dialog.start();
    const api = triggerApi({
      context: ctx,
      line: dialog.line,
      healthy: dialog.healthy,
      trigger,
      readCall,
      onFailure: (error) => {
        assert.equal(error.code, "trigger_source_error");
        rejectionCount++;
      },
    });
    const detach = proxy.onVoice((...args) => api.observe(...args));
    const channel = { id: leg, protocol_id: ctx.callId };
    const ari = (type, fields = {}) =>
      dialog.line.observeAri(JSON.stringify({ type, channel, ...fields }));
    const emit = (type, atMs, fields = {}) => frame({ type, atMs, ...fields });
    now = 290;
    emit("calling", 284, { callId: ctx.callId });
    const stasis = (overrideId) =>
      ari(
        "StasisStart",
        overrideId ? { channel: { id: overrideId, protocol_id: ctx.callId } } : {},
      );
    function bridge() {
      now = 350;
      emit("answered", 336, { status: 200 });
      ari("ChannelEnteredBridge", { bridge: { id: "bridge" } });
      emit("rtp", 349, { direction: "ua_to_pbx_rtp" });
      emit("rtp", 349, { direction: "pbx_to_ua_rtp" });
      now = 563;
      emit("speech_started", 563, { id: 1 });
    }
    async function close() {
      controller.abort();
      dialog.hangup();
      await trigger.done;
      detach();
    }
    return { stasis, bridge, close, ctx, dialog, trigger, ari, setNow: (v) => (now = v) };
  }

  let active;
  let pending;
  let oldPending;
  const hasPrior = [
    "previousAfterSwitch",
    "previousBeforeAdmission",
    "previousBeforeStasis",
    "previousAdmittedWithoutSessionPost",
    "oldResponseAfterSwitch",
    "otherSessionAfterPrevious",
    "noAdmissionAfterPrevious",
    "unverifiedPriorCall",
  ].includes(kind);

  try {
    if (hasPrior) {
      const old = await open("VA-R01", "old-leg");
      old.stasis();
      old.bridge();
      incompleteAdmission = priorIncompleteAdmission;
      admissionFailure = priorAdmissionFailure;
      await admit("old-leg");
      incompleteAdmission = false;
      admissionFailure = false;
      if (kind === "oldResponseAfterSwitch") {
        holdOldResponse = true;
        oldPending = post(previous, "events");
        await started.promise;
        assert.equal(forwarded, 1);
        holdOldResponse = false;
      } else if (!skipPriorPost && !priorIncompleteAdmission && !priorAdmissionFailure) {
        assert.equal((await post(previous, "events")).statusCode, 201);
      }
      await old.close();
      forwarded = 0;
    }

    active = await open("VA-A01", "current-leg");
    if (kind === "admitBeforeStasis" || kind === "sessionBeforeStasis") {
      await admit("current-leg");
    }
    if (kind !== "previousBeforeStasis" && kind !== "sessionBeforeStasis") {
      active.stasis();
      if (kind === "conflictingStasisStart") active.stasis("second-leg");
      active.bridge();
    }

    if (kind === "pendingAdmission") {
      pending = admit("current-leg");
      await started.promise;
    } else if (kind === "differentLeg") {
      await admit("other-leg");
    } else if (kind === "incompleteAdmission") {
      incompleteAdmission = true;
      await admit("current-leg");
      incompleteAdmission = false;
    } else if (kind === "failedAdmission") {
      admissionFailure = true;
      const failedReply = await admit("current-leg");
      assert.equal(failedReply.statusCode, 500);
      admissionFailure = false;
    } else if (
      ![
        "noAdmission",
        "noAdmissionAfterPrevious",
        "admitBeforeStasis",
        "sessionBeforeStasis",
        "previousBeforeAdmission",
        "previousBeforeStasis",
      ].includes(kind)
    ) {
      await admit("current-leg");
    }

    if (oldPending) {
      hold.resolve();
      assert.equal((await oldPending).statusCode, 201);
      assert.equal(active.dialog.line.diagnostics().foreign.voiceApi, 0);
    }

    const target =
      targetSession ??
      (kind.startsWith("previous")
        ? previous
        : kind.startsWith("otherSession")
          ? unrelated
          : current);

    let rejected = false;
    try {
      assert.equal((await post(target)).statusCode, 201);
    } catch (error) {
      assert.equal(error.code, "trigger_source_error");
      rejected = true;
    }

    const result = {
      rejected,
      rejectionCount,
      forwarded,
      played,
      commands: active.trigger.commands().length,
      trace: structuredClone(active.ctx.trace),
      foreignAfterReject: active.dialog.line.diagnostics().foreign,
      sourceAfterPending: undefined,
    };

    if (pending) {
      hold.resolve();
      assert.equal((await pending).statusCode, 201);
      assert.equal(active.dialog.line.diagnostics().foreign.voiceApi, 1);
      assert.equal(forwarded, 0);
      result.sourceAfterPending = structuredClone(active.ctx.trace.voiceApiSource);
    }

    return result;
  } finally {
    hold.resolve();
    await active?.close();
    await proxy.close();
  }
}

const EXPECTED_SOURCE_ERROR = {
  foreign: { ari: 0, voiceApi: 1 },
  unmatched: [],
  missing: [],
  failure: null,
};

for (const kind of [
  "sameSession",
  "admitBeforeStasis",
  "oldResponseAfterSwitch",
]) {
  test("positive control keeps normal forwarding without voiceApiSource: " + kind, async (t) => {
    const r = await runScenario(t, { kind });
    assert.equal(r.rejected, false);
    assert.equal(r.rejectionCount, 0);
    assert.equal(r.forwarded, 1);
    assert.equal(r.played, 0);
    assert.equal(r.commands, 0);
    assert.equal(r.trace.sourceError, undefined);
    assert.equal(r.trace.voiceApiSource, undefined);
  });
}

for (const spec of [
  {
    name: "previousAfterSwitch",
    config: { kind: "previousAfterSwitch" },
    expected: {
      category: "bound_other_session",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: true,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "previousBeforeAdmission",
    config: { kind: "previousBeforeAdmission" },
    expected: {
      category: "admission_not_observed",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "not_observed",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: true,
      ordinal: 1,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "previousBeforeStasis",
    config: { kind: "previousBeforeStasis" },
    expected: {
      category: "awaiting_stasis",
      requestKind: "events",
      stage: "sip_answer",
      carrierObserved: false,
      admissionState: "not_observed",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: true,
      ordinal: 1,
      atMs: 290,
      sinceLastEventMs: 0,
      sinceLastFrameMs: 6,
      sinceCarrierStasisMs: null,
    },
  },
  {
    name: "previousAdmittedWithoutSessionPost",
    config: { kind: "previousAdmittedWithoutSessionPost", skipPriorPost: true, targetSession: previous },
    expected: {
      category: "bound_other_session",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: true,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "otherSession",
    config: { kind: "otherSession" },
    expected: {
      category: "bound_other_session",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "otherSessionAfterPrevious",
    config: { kind: "otherSessionAfterPrevious" },
    expected: {
      category: "bound_other_session",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: false,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "noAdmission",
    config: { kind: "noAdmission" },
    expected: {
      category: "admission_not_observed",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "not_observed",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 1,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "noAdmissionAfterPrevious",
    config: { kind: "noAdmissionAfterPrevious" },
    expected: {
      category: "admission_not_observed",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "not_observed",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: false,
      ordinal: 1,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "pendingAdmission",
    config: { kind: "pendingAdmission" },
    expected: {
      category: "admission_pending",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "pending",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "differentLeg",
    config: { kind: "differentLeg" },
    expected: {
      category: "bound_other_leg",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "other_leg_only",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "sessionBeforeStasis",
    config: { kind: "sessionBeforeStasis" },
    expected: {
      category: "awaiting_stasis",
      requestKind: "events",
      stage: "sip_answer",
      carrierObserved: false,
      admissionState: "unverified_channel",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 290,
      sinceLastEventMs: 0,
      sinceLastFrameMs: 6,
      sinceCarrierStasisMs: null,
    },
  },
  {
    name: "incompleteAdmission",
    config: { kind: "incompleteAdmission" },
    expected: {
      category: "unknown",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "failedAdmission",
    config: { kind: "failedAdmission" },
    expected: {
      category: "unknown",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "conflictingStasisStart",
    config: { kind: "conflictingStasisStart", targetSession: unrelated },
    expected: {
      category: "unknown",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "unverifiedPriorCall",
    config: {
      kind: "unverifiedPriorCall",
      priorIncompleteAdmission: true,
      targetSession: previous,
    },
    expected: {
      category: "bound_other_session",
      requestKind: "events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
]) {
  test("rejection keeps trigger_source_error with de-identified attribution: " + spec.name, async (t) => {
    const r = await runScenario(t, spec.config);
    assert.equal(r.rejected, true);
    assert.equal(r.rejectionCount, 1);
    assert.equal(r.forwarded, 0);
    assert.equal(r.played, 0);
    assert.equal(r.commands, 0);
    assert.deepEqual(r.trace.sourceError, EXPECTED_SOURCE_ERROR);
    assert.deepEqual(r.trace.voiceApiSource, spec.expected);
    assertClosedVocabulary(r.trace.voiceApiSource);
    if (r.sourceAfterPending) {
      assert.deepEqual(r.sourceAfterPending, spec.expected);
    }
  });
}

test("voiceApiSource never leaks identifiers, routes, phone numbers, transcripts, or raw errors", async (t) => {
  const r = await runScenario(t, {
    kind: "otherSession",
    requestPath: secretRouteSuffix,
    requestBody: {
      phone: secretPhone,
      transcript: secretTranscript,
      detail: secretErrorText,
    },
  });
  assert.equal(r.rejected, true);
  assert.equal(r.forwarded, 0);
  assert.equal(r.trace.voiceApiSource.requestKind, "other_session_post");
  assertClosedVocabulary(r.trace.voiceApiSource);
  const serialized = JSON.stringify(r.trace.voiceApiSource);
  for (const secret of [
    previous,
    current,
    unrelated,
    secretPhone,
    secretTranscript,
    secretErrorText,
    secretRouteSuffix,
    "old-leg",
    "current-leg",
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
});

test("foreign confirmation tool-execution is blocked before forwarding or reading the call", async (t) => {
  let readCallCount = 0;
  const r = await runScenario(t, {
    kind: "otherSession",
    requestPath: "tool-executions",
    requestBody: {
      toolCall: {
        name: "respond_to_confirmation",
        args: { decision: "confirm", proposal_ref: "prop-secret" },
      },
      trustedContext: {
        voiceSessionId: unrelated,
        providerCallId: "wire-secret",
      },
    },
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call for rejected foreign request");
    },
  });
  assert.equal(r.rejected, true);
  assert.equal(r.forwarded, 0);
  assert.equal(readCallCount, 0);
  assert.equal(r.trace.voiceApiSource.category, "bound_other_session");
  assert.equal(r.trace.voiceApiSource.requestKind, "tool_executions");
  assert.equal(r.trace.voiceApiSource.sameSession, false);
  assert.equal(
    JSON.stringify(r.trace.voiceApiSource).includes("prop-secret"),
    false,
  );
});

test("foreign ARI and unobserved tool errors leave voiceApiSource unset", async () => {
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  for (const mode of ["ari", "unmatched_tool"]) {
    const ctx = await prepareScenario({ library, id: "VA-A01" });
    const controller = new AbortController();
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      makeUa() {
        return { dial() {}, play() {}, hangup() {} };
      },
    });
    const trigger = dialog.start();
    try {
      if (mode === "ari") {
        dialog.line.observeAri(
          JSON.stringify({
            type: "StasisStart",
            channel: { id: "foreign-ch", protocol_id: "foreign-call" },
          }),
        );
      } else {
        dialog.line.observeAri(
          JSON.stringify({
            type: "StasisStart",
            channel: { id: "ch", protocol_id: ctx.callId },
          }),
        );
        await dialog.line.observeFetch(async () =>
          formalReply({ sessionId: current }),
        )("http://127.0.0.1/api/callcenter/voice/pbx/admissions", {
          method: "POST",
          body: JSON.stringify({ providerCallId: "ch" }),
        });
        await dialog.line.observeFetch(async () => formalReply({}))(
          "http://127.0.0.1/api/callcenter/voice/sessions/" +
            current +
            "/tool-executions",
          {
            method: "POST",
            body: JSON.stringify({
              toolCall: { name: "request_handoff", args: {} },
              trustedContext: {
                voiceSessionId: current,
                providerCallId: "unobserved-wire",
              },
            }),
          },
        );
      }
      assert.throws(() => dialog.healthy(), /trigger_source_error/u);
      assert.equal(ctx.trace.voiceApiSource, undefined);
      assert.ok(ctx.trace.sourceError);
    } finally {
      controller.abort();
      dialog.hangup();
      await trigger.done;
    }
  }
});

test("offline discovery collects trigger-source-attribution.test.mjs", () => {
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .trim()
    .split("\n");
  const files = discoverOfflineFiles(tracked);
  assert.ok(
    files.includes(
      "tests/e2e/voice-audio/compose/trigger-source-attribution.test.mjs",
    ),
  );
});

async function runInterleavedScenario(
  t,
  {
    withPrior = false,
    priorLeg = "old-leg",
    currentLeg = "current-leg",
    admitSession,
    admitReply,
    priorPost,
    holdOld = false,
    readCall,
  } = {},
) {
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  let forwarded = 0;
  let rejectionCount = 0;
  let played = 0;
  let holdOldResponse = false;
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  const proxy = await observeBookingApi({
    baseUrl: "http://127.0.0.1:1/api",
    port: 0,
    candidateSha,
    inline: true,
  });

  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const method = (init.method ?? "GET").toUpperCase();
    const admission = new URL(url).pathname.endsWith("/pbx/admissions");
    const rawText =
      method === "GET" || init.body === undefined || init.body === null
        ? ""
        : Buffer.from(init.body).toString();
    const request = rawText ? JSON.parse(rawText) : undefined;
    if (!admission) forwarded++;
    if (!admission && holdOldResponse) {
      started.resolve();
      await hold.promise;
    }
    const reply = formalReply(
      admission
        ? admitReply
          ? admitReply(request)
          : {
              sessionId: admitSession
                ? admitSession(request)
                : request.providerCallId === "old-leg"
                  ? previous
                  : current,
            }
        : {},
    );
    reply.headers.set("x-drts-candidate-sha", candidateSha);
    return reply;
  });

  const sendMethod = (method, path, body) => {
    const normalized = method.toUpperCase();
    const rawBody =
      normalized === "GET" || body === undefined
        ? Buffer.alloc(0)
        : Buffer.from(JSON.stringify(body));
    return proxy.forward(
      {
        method: normalized,
        headers:
          normalized === "GET" ? {} : { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      rawBody,
    );
  };
  const sendRaw = (path, rawBody) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(rawBody),
    );
  const send = (path, body = {}) => sendRaw(path, JSON.stringify(body));
  const get = (path) => sendMethod("GET", path);
  const admit = (id) => send("pbx/admissions", { providerCallId: id });
  const post = (id, path, body = {}) =>
    send("sessions/" + encodeURIComponent(id) + "/" + path, body);

  async function open(id, leg) {
    const controller = new AbortController();
    let now = 0;
    let frame;
    const clock = { now: () => now, at: () => () => {} };
    const ctx = await prepareScenario({ library, id, clock });
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      makeUa({ onFrame }) {
        frame = onFrame;
        return {
          dial() {},
          play() {
            played++;
          },
          hangup() {},
        };
      },
    });
    const trigger = dialog.start();
    const api = triggerApi({
      context: ctx,
      line: dialog.line,
      healthy: dialog.healthy,
      trigger,
      readCall,
      onFailure: (error) => {
        assert.equal(error.code, "trigger_source_error");
        rejectionCount++;
      },
    });
    const detach = proxy.onVoice((...args) => api.observe(...args));
    const channel = { id: leg, protocol_id: ctx.callId };
    const ari = (type, fields = {}) =>
      dialog.line.observeAri(JSON.stringify({ type, channel, ...fields }));
    const emit = (type, atMs, fields = {}) => frame({ type, atMs, ...fields });
    now = 290;
    emit("calling", 284, { callId: ctx.callId });
    const stasis = () => ari("StasisStart");
    function bridge() {
      now = 350;
      emit("answered", 336, { status: 200 });
      ari("ChannelEnteredBridge", { bridge: { id: "bridge" } });
      emit("rtp", 349, { direction: "ua_to_pbx_rtp" });
      emit("rtp", 349, { direction: "pbx_to_ua_rtp" });
      now = 563;
      emit("speech_started", 563, { id: 1 });
    }
    async function close() {
      controller.abort();
      dialog.hangup();
      await trigger.done;
      detach();
    }
    return { stasis, bridge, close, ctx, dialog, trigger, setNow: (v) => (now = v) };
  }

  let active;
  let oldPending;
  t.after(async () => {
    hold.resolve();
    await active?.close();
    await proxy.close();
  });

  if (withPrior) {
    const old = await open("VA-R01", priorLeg);
    old.stasis();
    old.bridge();
    const oldAdmit = await admit(priorLeg);
    if (admitReply) {
      const oldWire = JSON.parse(oldAdmit.body.toString()).data;
      const expectedOld = admitReply({ providerCallId: priorLeg });
      assert.equal(oldWire.session_id, expectedOld.sessionId);
      assert.equal(oldWire.carrier_leg_id, expectedOld.carrierLegId);
      assert.equal(oldWire.brand_id, expectedOld.brandId);
    }
    if (holdOld) {
      holdOldResponse = true;
      oldPending = post(previous, "events");
      await started.promise;
      holdOldResponse = false;
    } else {
      assert.equal(
        (priorPost ? await priorPost(post) : await post(previous, "events"))
          .statusCode,
        201,
      );
    }
    await old.close();
    forwarded = 0;
  }

  active = await open("VA-A01", currentLeg);
  active.stasis();
  active.bridge();
  const currAdmit = await admit(currentLeg);
  if (admitReply) {
    const currWire = JSON.parse(currAdmit.body.toString()).data;
    const expectedCurr = admitReply({ providerCallId: currentLeg });
    assert.equal(currWire.session_id, expectedCurr.sessionId);
    assert.equal(currWire.carrier_leg_id, expectedCurr.carrierLegId);
    assert.equal(currWire.brand_id, expectedCurr.brandId);
  }
  if (oldPending) {
    hold.resolve();
    assert.equal((await oldPending).statusCode, 201);
  }
  return {
    send,
    sendMethod,
    get,
    admit,
    post,
    setNow: active.setNow,
    stats: () => ({
      forwarded,
      played,
      rejectionCount,
      commands: active.trigger.commands().length,
      foreign: active.dialog.line.diagnostics().foreign,
      sourceError: structuredClone(active.ctx.trace.sourceError),
      voiceApiSource: structuredClone(active.ctx.trace.voiceApiSource),
    }),
  };
}

for (const spec of [
  {
    name: "empty session id without prior call",
    withPrior: false,
    sendReq: (h) => h.post("", "recording-events"),
    requestKind: "recording_events",
  },
  {
    name: "empty session id after bound prior call",
    withPrior: true,
    sendReq: (h) => h.post("", "recording-events"),
    requestKind: "recording_events",
  },
  {
    name: "missing session segment /sessions",
    withPrior: false,
    sendReq: (h) => h.send("sessions"),
    requestKind: "other_session_post",
  },
  {
    name: "missing session segment /sessions/",
    withPrior: false,
    sendReq: (h) => h.send("sessions/"),
    requestKind: "other_session_post",
  },
]) {
  test("single missing or empty session id records unknown attribution: " + spec.name, async (t) => {
    const h = await runInterleavedScenario(t, { withPrior: spec.withPrior });
    const [res] = await Promise.allSettled([spec.sendReq(h)]);
    assert.equal(res.status, "rejected");
    assert.equal(res.reason?.code, "trigger_source_error");
    const s = h.stats();
    assert.equal(s.rejectionCount, 1);
    assert.equal(s.forwarded, 0);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(s.voiceApiSource, {
      category: "unknown",
      requestKind: spec.requestKind,
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    });
    assertClosedVocabulary(s.voiceApiSource);
  });
}

test("interleaved valid events then empty-id recording-events attributes strictly to the empty-id request", async (t) => {
  const h = await runInterleavedScenario(t);
  const a = h.post(current, "events", {
    phone: secretPhone,
    transcript: secretTranscript,
  });
  h.setNow(564);
  const b = h.post("", "recording-events", { detail: secretErrorText });
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(
    results.map((r) => [r.status, r.reason?.code]),
    [
      ["rejected", "trigger_source_error"],
      ["rejected", "trigger_source_error"],
    ],
  );
  const s = h.stats();
  assert.equal(s.rejectionCount, 2);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(s.voiceApiSource, {
    category: "unknown",
    requestKind: "recording_events",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 3,
    atMs: 564,
    sinceLastEventMs: 214,
    sinceLastFrameMs: 1,
    sinceCarrierStasisMs: 274,
  });
  assertClosedVocabulary(s.voiceApiSource);
  const serialized = JSON.stringify(s.voiceApiSource);
  for (const secret of [current, secretPhone, secretTranscript, secretErrorText]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
});

test("interleaved valid confirmation tool-executions then empty-id recording-events blocks both with zero reads and attributes to recording_events", async (t) => {
  let readCallCount = 0;
  const h = await runInterleavedScenario(t, {
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call when interleaved foreign request arrives");
    },
  });
  const a = h.post(current, "tool-executions", {
    toolCall: {
      name: "respond_to_confirmation",
      args: { decision: "confirm", proposal_ref: "prop-secret-interleaved" },
    },
    trustedContext: { voiceSessionId: current, providerCallId: "current-leg" },
  });
  h.setNow(564);
  const b = h.post("", "recording-events");
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(
    results.map((r) => [r.status, r.reason?.code]),
    [
      ["rejected", "trigger_source_error"],
      ["rejected", "trigger_source_error"],
    ],
  );
  const s = h.stats();
  assert.equal(readCallCount, 0);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.equal(s.voiceApiSource.category, "unknown");
  assert.equal(s.voiceApiSource.requestKind, "recording_events");
  assert.equal(s.voiceApiSource.ordinal, 3);
  assert.equal(s.voiceApiSource.atMs, 564);
  assertClosedVocabulary(s.voiceApiSource);
  assert.equal(
    JSON.stringify(s.voiceApiSource).includes("prop-secret-interleaved"),
    false,
  );
});

test("interleaved valid events then true cross-session recording-events attributes strictly to bound_other_session", async (t) => {
  const h = await runInterleavedScenario(t);
  const a = h.post(current, "events");
  h.setNow(564);
  const b = h.post(unrelated, "recording-events");
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(
    results.map((r) => [r.status, r.reason?.code]),
    [
      ["rejected", "trigger_source_error"],
      ["rejected", "trigger_source_error"],
    ],
  );
  const s = h.stats();
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(s.voiceApiSource, {
    category: "bound_other_session",
    requestKind: "recording_events",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "bound",
    sameSessionVerifiable: true,
    sameSession: false,
    previousSessionMatch: null,
    ordinal: 3,
    atMs: 564,
    sinceLastEventMs: 214,
    sinceLastFrameMs: 1,
    sinceCarrierStasisMs: 274,
  });
  assertClosedVocabulary(s.voiceApiSource);
});

test("interleaved two foreign requests locks attribution onto the first 0->1 empty-id request", async (t) => {
  const h = await runInterleavedScenario(t);
  const a = h.post("", "recording-events");
  h.setNow(564);
  const b = h.post(unrelated, "events");
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(
    results.map((r) => [r.status, r.reason?.code]),
    [
      ["rejected", "trigger_source_error"],
      ["rejected", "trigger_source_error"],
    ],
  );
  const s = h.stats();
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 2 });
  assert.deepEqual(s.voiceApiSource, {
    category: "unknown",
    requestKind: "recording_events",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });
  assertClosedVocabulary(s.voiceApiSource);
});

test("concurrent normal same-session requests forward cleanly without voiceApiSource", async (t) => {
  const h = await runInterleavedScenario(t);
  const replies = await Promise.all([
    h.post(current, "events"),
    h.post(current, "recording-events"),
  ]);
  assert.deepEqual(
    replies.map((r) => r.statusCode),
    [201, 201],
  );
  const s = h.stats();
  assert.equal(s.forwarded, 2);
  assert.equal(s.rejectionCount, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 });
  assert.equal(s.sourceError, undefined);
  assert.equal(s.voiceApiSource, undefined);
});

async function runUnboundScenario(
  t,
  {
    withPrior = false,
    mode,
    readCall,
  },
) {
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  let forwarded = 0;
  let rejectionCount = 0;
  let played = 0;
  let holdAdmission = false;
  let admissionFailure = false;
  let missingProviderCallId = false;
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();

  const proxy = await observeBookingApi({
    baseUrl: "http://127.0.0.1:1/api",
    port: 0,
    candidateSha,
    inline: true,
  });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const admission = new URL(url).pathname.endsWith("/pbx/admissions");
    const request = JSON.parse(Buffer.from(init.body).toString());
    if (!admission) forwarded++;
    if (admission && holdAdmission) {
      started.resolve();
      await hold.promise;
    }
    if (admission && admissionFailure) {
      const reply = new Response(
        JSON.stringify({
          error: { code: "UPSTREAM_FAIL", message: secretErrorText },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
      reply.headers.set("x-drts-candidate-sha", candidateSha);
      return reply;
    }
    const reply = formalReply(
      admission
        ? {
            sessionId:
              request.providerCallId === "old-leg" ? previous : current,
          }
        : {},
    );
    reply.headers.set("x-drts-candidate-sha", candidateSha);
    return reply;
  });

  const sendRaw = (path, rawBody) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(rawBody),
    );
  const send = (path, body = {}) => sendRaw(path, JSON.stringify(body));
  const admit = (id) =>
    send("pbx/admissions", missingProviderCallId ? {} : { providerCallId: id });
  const post = (id, path, body = {}) =>
    send("sessions/" + encodeURIComponent(id) + "/" + path, body);

  async function open(id, leg, { emitCalling = true, initialNow = 290 } = {}) {
    const controller = new AbortController();
    let now = initialNow;
    let frame;
    const clock = { now: () => now, at: () => () => {} };
    const ctx = await prepareScenario({ library, id, clock });
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      makeUa({ onFrame }) {
        frame = onFrame;
        return {
          dial() {},
          play() {
            played++;
          },
          hangup() {},
        };
      },
    });
    const trigger = dialog.start();
    const api = triggerApi({
      context: ctx,
      line: dialog.line,
      healthy: dialog.healthy,
      trigger,
      readCall,
      onFailure: (error) => {
        assert.equal(error.code, "trigger_source_error");
        rejectionCount++;
      },
    });
    const detach = proxy.onVoice((...args) => api.observe(...args));
    const channel = { id: leg, protocol_id: ctx.callId };
    const ari = (type, fields = {}) =>
      dialog.line.observeAri(JSON.stringify({ type, channel, ...fields }));
    const emit = (type, atMs, fields = {}) => frame({ type, atMs, ...fields });
    if (emitCalling) {
      now = 290;
      emit("calling", 284, { callId: ctx.callId });
    }
    const stasis = () => ari("StasisStart");
    function bridge() {
      now = 350;
      emit("answered", 336, { status: 200 });
      ari("ChannelEnteredBridge", { bridge: { id: "bridge" } });
      emit("rtp", 349, { direction: "ua_to_pbx_rtp" });
      emit("rtp", 349, { direction: "pbx_to_ua_rtp" });
      now = 563;
      emit("speech_started", 563, { id: 1 });
    }
    async function close() {
      controller.abort();
      dialog.hangup();
      await trigger.done;
      detach();
    }
    return {
      stasis,
      bridge,
      close,
      ctx,
      dialog,
      trigger,
      setNow: (v) => (now = v),
    };
  }

  let active;
  let pending;
  t.after(async () => {
    hold.resolve();
    await active?.close();
    await proxy.close();
  });

  if (withPrior) {
    const old = await open("VA-R01", "old-leg");
    old.stasis();
    old.bridge();
    await admit("old-leg");
    assert.equal((await post(previous, "events")).statusCode, 201);
    await old.close();
    forwarded = 0;
  }

  if (mode === "beforeStasis" || mode === "malformedAdmissionBeforeStasis") {
    active = await open("VA-A01", "current-leg", {
      emitCalling: false,
      initialNow: 118,
    });
    if (mode === "malformedAdmissionBeforeStasis") {
      missingProviderCallId = true;
      await admit("current-leg");
      missingProviderCallId = false;
    }
  } else {
    active = await open("VA-A01", "current-leg");
    active.stasis();
    active.bridge();
    if (mode === "pending") {
      holdAdmission = true;
      pending = admit("current-leg");
      await started.promise;
      active.setNow(564);
    } else if (mode === "failedAdmission") {
      admissionFailure = true;
      const failedReply = await admit("current-leg");
      assert.equal(failedReply.statusCode, 500);
      admissionFailure = false;
    } else if (mode === "bound") {
      await admit("current-leg");
    }
  }

  const releasePending = async () => {
    if (!pending) return null;
    hold.resolve();
    const res = await pending;
    pending = undefined;
    return res;
  };

  return {
    send,
    post,
    setNow: active.setNow,
    releasePending,
    healthy: active.dialog.healthy,
    stats: () => ({
      forwarded,
      played,
      rejectionCount,
      commands: active.trigger.commands().length,
      foreign: active.dialog.line.diagnostics().foreign,
      sourceError: structuredClone(active.ctx.trace.sourceError),
      voiceApiSource: structuredClone(active.ctx.trace.voiceApiSource),
    }),
  };
}

test("pending admission rejects missing session segment /sessions before forwarding and stays rejected after admission resolves", async (t) => {
  let readCallCount = 0;
  const h = await runUnboundScenario(t, {
    mode: "pending",
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call for unverifiable missing session segment");
    },
  });
  await assert.rejects(
    h.send("sessions", {
      phone: secretPhone,
      transcript: secretTranscript,
      detail: secretErrorText,
    }),
    (err) => err.code === "trigger_source_error",
  );
  const expected = {
    category: "unknown",
    requestKind: "other_session_post",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 564,
    sinceLastEventMs: 214,
    sinceLastFrameMs: 1,
    sinceCarrierStasisMs: 274,
  };
  const beforeRelease = h.stats();
  assert.equal(beforeRelease.rejectionCount, 1);
  assert.equal(beforeRelease.forwarded, 0);
  assert.equal(beforeRelease.played, 0);
  assert.equal(beforeRelease.commands, 0);
  assert.equal(readCallCount, 0);
  assert.deepEqual(beforeRelease.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(beforeRelease.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(beforeRelease.voiceApiSource, expected);
  assertClosedVocabulary(beforeRelease.voiceApiSource);
  const serialized = JSON.stringify(beforeRelease.voiceApiSource);
  for (const secret of [current, secretPhone, secretTranscript, secretErrorText]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }

  const admitRes = await h.releasePending();
  assert.equal(admitRes.statusCode, 201);
  assert.throws(() => h.healthy(), /trigger_source_error/u);
  const afterRelease = h.stats();
  assert.equal(afterRelease.forwarded, 0);
  assert.deepEqual(afterRelease.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(afterRelease.voiceApiSource, expected);

  await assert.rejects(
    h.post(current, "events"),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(h.stats().forwarded, 0);
  assert.equal(readCallCount, 0);
});

for (const spec of [
  {
    name: "before StasisStart at 118ms without prior call",
    withPrior: false,
    mode: "beforeStasis",
    expected: {
      category: "unknown",
      requestKind: "other_session_post",
      stage: "sip_invite",
      carrierObserved: false,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 1,
      atMs: 118,
      sinceLastEventMs: null,
      sinceLastFrameMs: null,
      sinceCarrierStasisMs: null,
    },
  },
  {
    name: "before StasisStart at 118ms after bound prior call",
    withPrior: true,
    mode: "beforeStasis",
    expected: {
      category: "unknown",
      requestKind: "other_session_post",
      stage: "sip_invite",
      carrierObserved: false,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 1,
      atMs: 118,
      sinceLastEventMs: null,
      sinceLastFrameMs: null,
      sinceCarrierStasisMs: null,
    },
  },
  {
    name: "after stasis and bridge before sending admission at 563ms",
    withPrior: false,
    mode: "beforeAdmission",
    expected: {
      category: "unknown",
      requestKind: "other_session_post",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 1,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "after failed admission at 563ms",
    withPrior: false,
    mode: "failedAdmission",
    expected: {
      category: "unknown",
      requestKind: "other_session_post",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
  {
    name: "after binding (bound control)",
    withPrior: false,
    mode: "bound",
    expected: {
      category: "unknown",
      requestKind: "other_session_post",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    },
  },
]) {
  test("missing session segment /sessions rejected fail-closed: " + spec.name, async (t) => {
    const h = await runUnboundScenario(t, {
      withPrior: spec.withPrior,
      mode: spec.mode,
    });
    await assert.rejects(
      h.send("sessions"),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.rejectionCount, 1);
    assert.equal(s.forwarded, 0);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
    assert.deepEqual(s.voiceApiSource, spec.expected);
    assertClosedVocabulary(s.voiceApiSource);
  });
}

for (const spec of [
  {
    name: "trailing-slash /sessions/",
    sendReq: (h) => h.send("sessions/"),
    requestKind: "other_session_post",
  },
  {
    name: "empty-id recording-events",
    sendReq: (h) => h.post("", "recording-events"),
    requestKind: "recording_events",
  },
]) {
  test("pending admission control rejects without double counting foreign.voiceApi: " + spec.name, async (t) => {
    const h = await runUnboundScenario(t, { mode: "pending" });
    await assert.rejects(
      spec.sendReq(h),
      (err) => err.code === "trigger_source_error",
    );
    const expected = {
      category: "unknown",
      requestKind: spec.requestKind,
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 564,
      sinceLastEventMs: 214,
      sinceLastFrameMs: 1,
      sinceCarrierStasisMs: 274,
    };
    const s = h.stats();
    assert.equal(s.rejectionCount, 1);
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
    assert.deepEqual(s.voiceApiSource, expected);
    assertClosedVocabulary(s.voiceApiSource);
    assert.equal((await h.releasePending()).statusCode, 201);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 1 });
    assert.equal(h.stats().forwarded, 0);
  });
}

test("interleaved unbound /sessions then unrelated events during pending admission locks onto first request", async (t) => {
  const h = await runUnboundScenario(t, { mode: "pending" });
  const a = h.send("sessions");
  h.setNow(565);
  const b = h.post(unrelated, "events");
  const results = await Promise.allSettled([a, b]);
  assert.deepEqual(
    results.map((r) => [r.status, r.reason?.code]),
    [
      ["rejected", "trigger_source_error"],
      ["rejected", "trigger_source_error"],
    ],
  );
  const s = h.stats();
  assert.equal(s.rejectionCount, 2);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 2 });
  assert.deepEqual(s.sourceError, {
    ...EXPECTED_SOURCE_ERROR,
    foreign: { ari: 0, voiceApi: 2 },
  });
  assert.deepEqual(s.voiceApiSource, {
    category: "unknown",
    requestKind: "other_session_post",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 564,
    sinceLastEventMs: 214,
    sinceLastFrameMs: 1,
    sinceCarrierStasisMs: 274,
  });
  assertClosedVocabulary(s.voiceApiSource);
  assert.equal((await h.releasePending()).statusCode, 201);
  assert.equal(h.stats().forwarded, 0);
});

test("malformed admission before StasisStart still rejects session POST fail-closed", async (t) => {
  const h = await runUnboundScenario(t, {
    mode: "malformedAdmissionBeforeStasis",
  });
  await assert.rejects(
    h.post(current, "events"),
    (err) => err.code === "trigger_source_error",
  );
  const s = h.stats();
  assert.equal(s.rejectionCount, 1);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(s.voiceApiSource, {
    category: "unknown",
    requestKind: "events",
    stage: "sip_invite",
    carrierObserved: false,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 118,
    sinceLastEventMs: null,
    sinceLastFrameMs: null,
    sinceCarrierStasisMs: null,
  });
  assertClosedVocabulary(s.voiceApiSource);
});

test("positive control: valid same-session request after pending admission resolves forwards once cleanly", async (t) => {
  const h = await runUnboundScenario(t, { mode: "pending" });
  assert.equal((await h.releasePending()).statusCode, 201);
  assert.equal((await h.post(current, "events")).statusCode, 201);
  const s = h.stats();
  assert.equal(s.forwarded, 1);
  assert.equal(s.rejectionCount, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 });
  assert.equal(s.sourceError, undefined);
  assert.equal(s.voiceApiSource, undefined);
});

test("F3: conflicting StasisStart targeting current session rejects events before forwarding", async (t) => {
  const r = await runScenario(t, {
    kind: "conflictingStasisStart",
    targetSession: current,
  });
  assert.equal(r.rejected, true);
  assert.equal(r.rejectionCount, 1);
  assert.equal(r.forwarded, 0);
  assert.equal(r.played, 0);
  assert.equal(r.commands, 0);
  assert.deepEqual(r.foreignAfterReject, { ari: 0, voiceApi: 1 });
  assert.deepEqual(r.trace.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(r.trace.voiceApiSource, {
    category: "unknown",
    requestKind: "events",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });
  assertClosedVocabulary(r.trace.voiceApiSource);
});

async function runBindingIntegrityScenario(
  t,
  {
    emitCalling = true,
    initialNow = 290,
    readCall,
    admitSession = () => current,
    admitReply,
  } = {},
) {
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  let forwarded = 0;
  let rejectionCount = 0;
  let played = 0;
  let wire = 0;
  const connection = digestBytes("connection");

  const proxy = await observeBookingApi({
    baseUrl: "http://127.0.0.1:1/api",
    port: 0,
    candidateSha,
    inline: true,
  });

  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const admission = new URL(url).pathname.endsWith("/pbx/admissions");
    const request = JSON.parse(Buffer.from(init.body).toString());
    if (!admission) forwarded++;
    const reply = formalReply(
      admission
        ? admitReply
          ? admitReply(request)
          : { sessionId: admitSession(request) }
        : {},
    );
    reply.headers.set("x-drts-candidate-sha", candidateSha);
    return reply;
  });

  const sendRaw = (path, rawBody) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(rawBody),
    );
  const send = (path, body = {}) => sendRaw(path, JSON.stringify(body));
  const admit = (id) => send("pbx/admissions", { providerCallId: id });
  const post = (id, path, body = {}) =>
    send("sessions/" + encodeURIComponent(id) + "/" + path, body);

  const controller = new AbortController();
  let now = initialNow;
  let frame;
  const clock = { now: () => now, at: () => () => {} };
  const ctx = await prepareScenario({ library, id: "VA-A01", clock });
  const dialog = createScenarioCall(ctx, {
    signal: controller.signal,
    makeUa({ onFrame }) {
      frame = onFrame;
      return {
        dial() {},
        play() {
          played++;
        },
        hangup() {},
      };
    },
  });
  const trigger = dialog.start();
  const api = triggerApi({
    context: ctx,
    line: dialog.line,
    healthy: dialog.healthy,
    trigger,
    readCall,
    onFailure: (error) => {
      assert.equal(error.code, "trigger_source_error");
      rejectionCount++;
    },
  });
  const detach = proxy.onVoice((...args) => api.observe(...args));
  const channel = { id: "current-leg", protocol_id: ctx.callId };
  const ari = (type, fields = {}) =>
    dialog.line.observeAri(JSON.stringify({ type, channel, ...fields }));
  const emit = (type, atMs, fields = {}) => frame({ type, atMs, ...fields });
  if (emitCalling) {
    now = 290;
    emit("calling", 284, { callId: ctx.callId });
  }
  const stasis = (overrideId) =>
    ari(
      "StasisStart",
      overrideId
        ? { channel: { id: overrideId, protocol_id: ctx.callId } }
        : {},
    );
  function bridge() {
    now = 350;
    emit("answered", 336, { status: 200 });
    ari("ChannelEnteredBridge", { bridge: { id: "bridge" } });
    emit("rtp", 349, { direction: "ua_to_pbx_rtp" });
    emit("rtp", 349, { direction: "pbx_to_ua_rtp" });
    now = 563;
    emit("speech_started", 563, { id: 1 });
  }
  function connectProvider() {
    dialog.line.observeProvider({
      event_type: "provider_connected",
      provider: "openai",
      connection_sha256: connection,
    });
  }
  function observeWire(name = "respond_to_confirmation") {
    const providerCallId = String(++wire);
    dialog.line.observeProvider({
      event_type: "arguments_complete",
      provider: "openai",
      connection_sha256: connection,
      call_id_sha256: digestBytes(providerCallId),
      tool_name: name,
    });
    return providerCallId;
  }
  function matchedConfirm(sessionId = current, proposalRef = "prop-secret-f3f4") {
    const providerCallId = observeWire("respond_to_confirmation");
    return {
      toolCall: {
        name: "respond_to_confirmation",
        args: {
          decision: "confirm",
          proposal_ref: proposalRef,
          phone: secretPhone,
          transcript: secretTranscript,
          detail: secretErrorText,
        },
      },
      trustedContext: {
        voiceSessionId: sessionId,
        providerCallId,
        providerConnectionGeneration: 1,
      },
    };
  }
  function stats() {
    const diag = dialog.line.diagnostics();
    return {
      forwarded,
      played,
      rejectionCount,
      commands: trigger.commands().length,
      foreign: diag.foreign,
      unmatchedTools: diag.unmatchedTools,
      held: diag.held,
      recordingToolEvents: dialog.line
        .recording()
        .filter(
          (e) =>
            e.type === "tool_call_started" ||
            e.type === "tool_call_completed",
        ).length,
      sourceError: structuredClone(ctx.trace.sourceError),
      voiceApiSource: structuredClone(ctx.trace.voiceApiSource),
    };
  }

  t.after(async () => {
    controller.abort();
    dialog.hangup();
    await trigger.done;
    detach();
    await proxy.close();
  });

  return {
    send,
    sendRaw,
    admit,
    post,
    stasis,
    bridge,
    connectProvider,
    observeWire,
    matchedConfirm,
    healthy: dialog.healthy,
    stats,
  };
}

function assertCleanRejectionNoToolEffects(s, expectedSource) {
  assert.equal(s.rejectionCount, 1);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(s.unmatchedTools, []);
  assert.equal(s.held.includes("tool_call_started"), false);
  assert.equal(s.held.includes("tool_call_completed"), false);
  assert.equal(s.recordingToolEvents, 0);
  assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(s.voiceApiSource, expectedSource);
  assertClosedVocabulary(s.voiceApiSource);
  const serialized = JSON.stringify(s.voiceApiSource);
  for (const secret of [
    current,
    unrelated,
    secretPhone,
    secretTranscript,
    secretErrorText,
    "prop-secret-f3f4",
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
}

test("F4: malformed admission before StasisStart rejects tool-executions with no unmatched or held tool events (no wire event)", async (t) => {
  let readCallCount = 0;
  const h = await runBindingIntegrityScenario(t, {
    emitCalling: false,
    initialNow: 118,
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call for malformed admission");
    },
  });
  await h.send("pbx/admissions", {});
  await assert.rejects(
    h.post(current, "tool-executions", {
      toolCall: {
        name: "respond_to_confirmation",
        args: { decision: "confirm", proposal_ref: "prop-secret-f3f4" },
      },
      trustedContext: { voiceSessionId: current, providerCallId: "fixture" },
    }),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(readCallCount, 0);
  assertCleanRejectionNoToolEffects(h.stats(), {
    category: "unknown",
    requestKind: "tool_executions",
    stage: "sip_invite",
    carrierObserved: false,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 118,
    sinceLastEventMs: null,
    sinceLastFrameMs: null,
    sinceCarrierStasisMs: null,
  });
});

test("F4: malformed admission before StasisStart rejects matched-wire confirmation tool-executions without tool observation side effects", async (t) => {
  let readCallCount = 0;
  const h = await runBindingIntegrityScenario(t, {
    emitCalling: false,
    initialNow: 118,
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call for malformed admission");
    },
  });
  await h.send("pbx/admissions", {});
  await assert.rejects(
    h.post(current, "tool-executions", h.matchedConfirm(current)),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(readCallCount, 0);
  assertCleanRejectionNoToolEffects(h.stats(), {
    category: "unknown",
    requestKind: "tool_executions",
    stage: "sip_invite",
    carrierObserved: false,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 118,
    sinceLastEventMs: null,
    sinceLastFrameMs: null,
    sinceCarrierStasisMs: null,
  });
});

test("F3: late conflicting StasisStart after admission rejects matched-wire confirmation tool-executions before observation", async (t) => {
  let readCallCount = 0;
  const h = await runBindingIntegrityScenario(t, {
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call on conflicting StasisStart");
    },
  });
  h.stasis();
  h.bridge();
  await h.admit("current-leg");
  h.stasis("second-leg");
  await assert.rejects(
    h.post(current, "tool-executions", h.matchedConfirm(current)),
    (err) => err.code === "trigger_source_error",
  );
  assert.throws(() => h.healthy(), /trigger_source_error/u);
  assert.equal(readCallCount, 0);
  assertCleanRejectionNoToolEffects(h.stats(), {
    category: "unknown",
    requestKind: "tool_executions",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 2,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });
});

test("F3: second channel admitted to same session rejects matched-wire confirmation tool-executions before observation", async (t) => {
  let readCallCount = 0;
  const h = await runBindingIntegrityScenario(t, {
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call when two channels share a session");
    },
  });
  h.stasis();
  h.bridge();
  await h.admit("current-leg");
  await h.admit("other-leg");
  await assert.rejects(
    h.post(current, "tool-executions", h.matchedConfirm(current)),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(readCallCount, 0);
  assertCleanRejectionNoToolEffects(h.stats(), {
    category: "unknown",
    requestKind: "tool_executions",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 3,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });
});

test("F3: same channel re-admitted to different session rejects matched-wire confirmation tool-executions before observation", async (t) => {
  let calls = 0;
  let readCallCount = 0;
  const h = await runBindingIntegrityScenario(t, {
    admitSession: () => (++calls === 1 ? current : unrelated),
    readCall: async () => {
      readCallCount++;
      throw Error("must not read call when channel re-admits to another session");
    },
  });
  h.stasis();
  h.bridge();
  await h.admit("current-leg");
  await h.admit("current-leg");
  await assert.rejects(
    h.post(unrelated, "tool-executions", h.matchedConfirm(unrelated)),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(readCallCount, 0);
  assertCleanRejectionNoToolEffects(h.stats(), {
    category: "unknown",
    requestKind: "tool_executions",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "unknown",
    sameSessionVerifiable: false,
    sameSession: null,
    previousSessionMatch: null,
    ordinal: 3,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });
});

for (const spec of [
  {
    name: "duplicate same-channel StasisStart",
    setup: async (h) => {
      h.stasis();
      h.stasis("current-leg");
      h.bridge();
      await h.admit("current-leg");
    },
  },
  {
    name: "sequential same-channel re-admission returning same session",
    setup: async (h) => {
      h.stasis();
      h.bridge();
      await h.admit("current-leg");
      await h.admit("current-leg");
    },
  },
]) {
  test("positive control: " + spec.name + " forwards matched confirmation tool-executions once", async (t) => {
    const h = await runBindingIntegrityScenario(t);
    await spec.setup(h);
    const res = await h.post(
      current,
      "tool-executions",
      h.matchedConfirm(current),
    );
    assert.equal(res.statusCode, 201);
    const s = h.stats();
    assert.equal(s.forwarded, 1);
    assert.equal(s.rejectionCount, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 });
    assert.equal(s.sourceError, undefined);
    assert.equal(s.voiceApiSource, undefined);
  });
}

test("negative controls: true cross-session and normal beforeStasis confirmation tool-executions reject with zero tool side effects", async (t) => {
  {
    let readCallCount = 0;
    const h = await runBindingIntegrityScenario(t, {
      readCall: async () => {
        readCallCount++;
        throw Error("must not read call on cross-session tool");
      },
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(unrelated, "tool-executions", h.matchedConfirm(unrelated)),
      (err) => err.code === "trigger_source_error",
    );
    assert.equal(readCallCount, 0);
    assertCleanRejectionNoToolEffects(h.stats(), {
      category: "bound_other_session",
      requestKind: "tool_executions",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    });
  }
  {
    let readCallCount = 0;
    const h = await runBindingIntegrityScenario(t, {
      emitCalling: false,
      initialNow: 118,
      readCall: async () => {
        readCallCount++;
        throw Error("must not read call before StasisStart");
      },
    });
    await assert.rejects(
      h.post(current, "tool-executions", {
        toolCall: {
          name: "respond_to_confirmation",
          args: { decision: "confirm", proposal_ref: "prop-secret-f3f4" },
        },
        trustedContext: { voiceSessionId: current, providerCallId: "fixture" },
      }),
      (err) => err.code === "trigger_source_error",
    );
    assert.equal(readCallCount, 0);
    assertCleanRejectionNoToolEffects(h.stats(), {
      category: "awaiting_stasis",
      requestKind: "tool_executions",
      stage: "sip_invite",
      carrierObserved: false,
      admissionState: "not_observed",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 1,
      atMs: 118,
      sinceLastEventMs: null,
      sinceLastFrameMs: null,
      sinceCarrierStasisMs: null,
    });
  }
});

// Pure-Node payload shapes matching the formal Zod schemas in
// packages/contracts/src/voice-agent-tools.ts and voice-dialogue.ts.
function schemaShapedToolConfirm(sessionId, providerCallId) {
  return {
    toolCall: {
      name: "respond_to_confirmation",
      args: {
        decision: "confirm",
        proposal_ref: "prop-secret-f3f4",
      },
    },
    trustedContext: {
      voiceSessionId: sessionId,
      resourceScopeId: "scope-f5",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-f5",
      providerCallId,
      executionRef: "exec-f5",
      sourceUtteranceRefs: ["utt-f5"],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
  };
}

function schemaShapedDisclosure(
  carrierChannelId,
  carrierLegId = "22222222-2222-4222-8222-222222222222",
) {
  return {
    captureId: "11111111-1111-4111-8111-111111111111",
    carrierLegId,
    carrierChannelId,
    asteriskId: "ast-local-1",
    markerId: "33333333-3333-4333-8333-333333333333",
    consentSourceEventId: `asterisk-dtmf:${"a".repeat(64)}`,
    audioSha256: "b".repeat(64),
    disclosureTextVersion: "v1",
    mediaEpoch: 0,
    controlSequence: 1,
    sessionVersion: 1,
    captureStartedAt: "2026-12-30T10:00:00.000Z",
    playbackCompletedAt: "2026-12-30T10:00:05.000Z",
    startMs: 100,
    endMs: 2000,
  };
}

function schemaShapedClosure({
  brandId = "brand-1",
  callId = "call-1",
  legId = "leg-1",
} = {}) {
  return {
    kind: "closure",
    eventKey: "evt-close-1",
    scope: {
      brandId,
      callId,
      recordingId: "rec-1",
      legId,
    },
    payload: {
      closedEventId: "closed-1",
      endedAt: "2026-12-30T10:01:00.000Z",
      endMs: 5000,
      checkpointRefs: [],
    },
  };
}

const EXPECTED_F5_SESSION_READY_UNKNOWN = (requestKind) => ({
  category: "unknown",
  requestKind,
  stage: "session_ready",
  carrierObserved: true,
  admissionState: "unknown",
  sameSessionVerifiable: false,
  sameSession: null,
  previousSessionMatch: null,
  ordinal: 2,
  atMs: 563,
  sinceLastEventMs: 213,
  sinceLastFrameMs: 0,
  sinceCarrierStasisMs: 273,
});

for (const spec of [
  {
    name: "mismatched trustedContext.voiceSessionId",
    build: (h) => h.matchedConfirm(unrelated),
  },
  {
    name: "missing trustedContext.voiceSessionId",
    build: (h) => {
      const body = h.matchedConfirm(current);
      delete body.trustedContext.voiceSessionId;
      return body;
    },
  },
  {
    name: "empty trustedContext.voiceSessionId",
    build: (h) => h.matchedConfirm(""),
  },
  {
    name: "non-string trustedContext.voiceSessionId",
    build: (h) => {
      const body = h.matchedConfirm(current);
      body.trustedContext.voiceSessionId = 123;
      return body;
    },
  },
  {
    name: "schema-shaped mismatch after provider_connected with matched wire",
    connect: true,
    build: (h) =>
      schemaShapedToolConfirm(unrelated, h.observeWire("respond_to_confirmation")),
  },
  {
    name: "schema-shaped mismatch after provider_connected without wire event",
    connect: true,
    build: () => schemaShapedToolConfirm(unrelated, "unmatched-wire"),
  },
]) {
  test("F5: tool-executions rejects before observation for " + spec.name, async (t) => {
    let readCallCount = 0;
    const h = await runBindingIntegrityScenario(t, {
      readCall: async () => {
        readCallCount++;
        throw Error("must not read call on contradictory tool-executions");
      },
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    if (spec.connect) h.connectProvider();
    const before = h.stats();
    await assert.rejects(
      h.post(current, "tool-executions", spec.build(h)),
      (err) => err.code === "trigger_source_error",
    );
    assert.equal(readCallCount, 0);
    const s = h.stats();
    assert.equal(s.played - before.played, 0);
    assert.equal(s.commands - before.commands, 0);
    assertCleanRejectionNoToolEffects(
      spec.connect ? { ...s, played: 0, commands: 0 } : s,
      spec.connect
        ? {
            ...EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
            stage: "ready",
            sinceLastEventMs: 0,
          }
        : EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
    );
  });
}

test("F5: tool-executions with JSON null or malformed secret body fails closed without TypeError or leakage", async (t) => {
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, "tool-executions", null),
      (err) => err.code === "trigger_source_error",
    );
    assertCleanRejectionNoToolEffects(
      h.stats(),
      EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
    );
  }
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(unrelated, "tool-executions", null),
      (err) => err.code === "trigger_source_error",
    );
    assertCleanRejectionNoToolEffects(h.stats(), {
      category: "bound_other_session",
      requestKind: "tool_executions",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "bound",
      sameSessionVerifiable: true,
      sameSession: false,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    });
  }
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.sendRaw(
        `sessions/${encodeURIComponent(current)}/tool-executions`,
        `{"broken":"${secretErrorText}","phone":"${secretPhone}"`,
      ),
      (err) => err.code === "trigger_source_error",
    );
    assertCleanRejectionNoToolEffects(
      h.stats(),
      EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
    );
  }
});

for (const spec of [
  {
    name: "pbx-handoff-reservation",
    path: "pbx-handoff-reservation",
    body: { carrierChannelId: "other-leg" },
    requestKind: "handoff",
  },
  {
    name: "pbx-recorded-disclosure",
    path: "pbx-recorded-disclosure",
    body: schemaShapedDisclosure("other-leg"),
    requestKind: "recorded_disclosure",
  },
  {
    name: "pbx-handoff-recovery",
    path: "pbx-handoff-recovery",
    body: { carrierChannelId: "other-leg" },
    requestKind: "handoff",
  },
  {
    name: "pbx-booking-readback-evidence",
    path: "pbx-booking-readback-evidence",
    body: { carrierChannelId: "other-leg" },
    requestKind: "booking_control",
  },
  {
    name: "handoffs/h1/pbx-dial-origin",
    path: "handoffs/h1/pbx-dial-origin",
    body: { proof: { carrierChannelId: "other-leg" } },
    requestKind: "handoff",
  },
]) {
  test("F5: contradictory carrierChannelId rejects on " + spec.name, async (t) => {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
    );
    assertCleanRejectionNoToolEffects(
      h.stats(),
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
    );
  });
}

test("F5: positive controls forward matching tool-executions (wire providerCallId != ARI channel) and PBX carrierChannelId routes", async (t) => {
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    h.connectProvider();
    const wireId = h.observeWire("respond_to_confirmation");
    const res = await h.post(
      current,
      "tool-executions",
      schemaShapedToolConfirm(current, wireId),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    const res = await h.post(current, "pbx-handoff-reservation", {
      carrierChannelId: "current-leg",
    });
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
  {
    const h = await runBindingIntegrityScenario(t);
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    const res = await h.post(
      current,
      "pbx-recorded-disclosure",
      schemaShapedDisclosure("current-leg"),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
});

for (const spec of [
  {
    name: "same leg reused prior session",
    options: { withPrior: true, priorLeg: "old-leg", currentLeg: "old-leg" },
    body: {},
  },
  {
    name: "different leg reused prior session",
    options: {
      withPrior: true,
      priorLeg: "old-leg",
      currentLeg: "current-leg",
      admitSession: () => previous,
    },
    body: {},
  },
  {
    name: "reused prior session with schema-shaped closure payload",
    options: { withPrior: true, priorLeg: "old-leg", currentLeg: "old-leg" },
    body: schemaShapedClosure(),
  },
]) {
  test("F6: adjacent call rejects cross-call session reuse: " + spec.name, async (t) => {
    const h = await runInterleavedScenario(t, spec.options);
    await assert.rejects(
      h.post(previous, "recording-events", spec.body),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.rejectionCount, 1);
    assert.equal(s.forwarded, 0);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
    assert.deepEqual(s.voiceApiSource, {
      category: "unknown",
      requestKind: "recording_events",
      stage: "session_ready",
      carrierObserved: true,
      admissionState: "unknown",
      sameSessionVerifiable: false,
      sameSession: null,
      previousSessionMatch: null,
      ordinal: 2,
      atMs: 563,
      sinceLastEventMs: 213,
      sinceLastFrameMs: 0,
      sinceCarrierStasisMs: 273,
    });
    assertClosedVocabulary(s.voiceApiSource);
    const serialized = JSON.stringify(s.voiceApiSource);
    assert.equal(serialized.includes(previous), false);
    assert.equal(serialized.includes("old-leg"), false);
  });
}

test("F6: admitBeforeStasis rejects reused prior session after StasisStart", async (t) => {
  const library = await loadScenarioTriggers({ candidateSha, env: {} });
  let forwarded = 0;
  let rejectionCount = 0;
  const proxy = await observeBookingApi({
    baseUrl: "http://127.0.0.1:1/api",
    port: 0,
    candidateSha,
    inline: true,
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const admission = new URL(url).pathname.endsWith("/pbx/admissions");
    if (!admission) forwarded++;
    const reply = formalReply(admission ? { sessionId: previous } : {});
    reply.headers.set("x-drts-candidate-sha", candidateSha);
    return reply;
  });
  const send = (path, body = {}) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(JSON.stringify(body)),
    );
  async function open(id) {
    const controller = new AbortController();
    let now = 290;
    let frame;
    const clock = { now: () => now, at: () => () => {} };
    const ctx = await prepareScenario({ library, id, clock });
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      makeUa({ onFrame }) {
        frame = onFrame;
        return { dial() {}, play() {}, hangup() {} };
      },
    });
    const trigger = dialog.start();
    const api = triggerApi({
      context: ctx,
      line: dialog.line,
      healthy: dialog.healthy,
      trigger,
      onFailure: (err) => {
        if (err.code === "trigger_source_error") rejectionCount++;
      },
    });
    const detach = proxy.onVoice((...args) => api.observe(...args));
    const channel = { id: "old-leg", protocol_id: ctx.callId };
    const ari = (type, fields = {}) =>
      dialog.line.observeAri(JSON.stringify({ type, channel, ...fields }));
    frame({ type: "calling", atMs: 284, callId: ctx.callId });
    return {
      ctx,
      dialog,
      stasis: () => ari("StasisStart"),
      bridge() {
        now = 350;
        frame({ type: "answered", atMs: 336, status: 200 });
        ari("ChannelEnteredBridge", { bridge: { id: "bridge" } });
        frame({ type: "rtp", atMs: 349, direction: "ua_to_pbx_rtp" });
        frame({ type: "rtp", atMs: 349, direction: "pbx_to_ua_rtp" });
        now = 563;
        frame({ type: "speech_started", atMs: 563, id: 1 });
      },
      async close() {
        controller.abort();
        dialog.hangup();
        await trigger.done;
        detach();
      },
    };
  }
  let active;
  t.after(async () => {
    await active?.close();
    await proxy.close();
  });
  const old = await open("VA-R01");
  old.stasis();
  old.bridge();
  await send("pbx/admissions", { providerCallId: "old-leg" });
  assert.equal(
    (await send(`sessions/${encodeURIComponent(previous)}/events`, {})).statusCode,
    201,
  );
  await old.close();
  forwarded = 0;

  active = await open("VA-A01");
  await send("pbx/admissions", { providerCallId: "old-leg" });
  active.stasis();
  active.bridge();
  await assert.rejects(
    send(`sessions/${encodeURIComponent(previous)}/recording-events`, {}),
    (err) => err.code === "trigger_source_error",
  );
  assert.equal(rejectionCount, 1);
  assert.equal(forwarded, 0);
  assert.deepEqual(active.dialog.line.diagnostics().foreign, {
    ari: 0,
    voiceApi: 1,
  });
  assert.equal(active.ctx.trace.voiceApiSource.category, "unknown");
  assert.equal(active.ctx.trace.voiceApiSource.previousSessionMatch, null);
  assertClosedVocabulary(active.ctx.trace.voiceApiSource);
});

test("F6: controls preserve distinct sessions, same-call duplicate readmission, and late prior response", async (t) => {
  {
    const h = await runInterleavedScenario(t, { withPrior: true });
    await assert.rejects(
      h.post(previous, "recording-events"),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.voiceApiSource.category, "bound_other_session");
    assert.equal(s.voiceApiSource.previousSessionMatch, true);
    assert.equal(s.voiceApiSource.sameSession, false);
  }
  {
    const h = await runInterleavedScenario(t, { withPrior: true });
    const res = await h.post(current, "recording-events");
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
  {
    const h = await runInterleavedScenario(t, { withPrior: true });
    await h.admit("current-leg");
    const res = await h.post(current, "events");
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
  {
    const h = await runInterleavedScenario(t, { withPrior: true, holdOld: true });
    const res = await h.post(current, "events");
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

const f5aBrand1 = "brand-sentinel-1111";
const f5aOtherBrand = "brand-sentinel-9999";
const f5aLegA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const f5aLegB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const f5aLegC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const f5aLegD = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function f5aAdmitReply(request) {
  return {
    sessionId: request.providerCallId === "old-leg" ? previous : current,
    brandId: f5aBrand1,
    carrierLegId: request.providerCallId === "old-leg" ? f5aLegA : f5aLegB,
  };
}

function assertNoF5aSecrets(source) {
  assertClosedVocabulary(source);
  const serialized = JSON.stringify(source);
  for (const secret of [
    previous,
    current,
    unrelated,
    f5aBrand1,
    f5aOtherBrand,
    f5aLegA,
    f5aLegB,
    f5aLegC,
    f5aLegD,
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
}

test("F5a: interleaved prior recording closure replayed on current route rejects without leaking identity", async (t) => {
  const closureA = schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA });
  const h = await runInterleavedScenario(t, {
    withPrior: true,
    admitReply: f5aAdmitReply,
    priorPost: (post) => post(previous, "recording-events", closureA),
  });
  await assert.rejects(
    h.post(current, "recording-events", closureA),
    (err) => err.code === "trigger_source_error",
  );
  const s = h.stats();
  assert.equal(s.rejectionCount, 1);
  assert.equal(s.forwarded, 0);
  assert.equal(s.played, 0);
  assert.equal(s.commands, 0);
  assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
  assert.deepEqual(s.sourceError, EXPECTED_SOURCE_ERROR);
  assert.deepEqual(
    s.voiceApiSource,
    EXPECTED_F5_SESSION_READY_UNKNOWN("recording_events"),
  );
  assertNoF5aSecrets(s.voiceApiSource);
});

test("F5a: controls preserve prior-route rejection and current-route recording closure with distinct scope.callId", async (t) => {
  const closureA = schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA });
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
      priorPost: (post) => post(previous, "recording-events", closureA),
    });
    await assert.rejects(
      h.post(previous, "recording-events", closureA),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.rejectionCount, 1);
    assert.equal(s.forwarded, 0);
    assert.equal(s.voiceApiSource.category, "bound_other_session");
    assert.equal(s.voiceApiSource.previousSessionMatch, true);
    assert.equal(s.voiceApiSource.sameSessionVerifiable, true);
    assert.equal(s.voiceApiSource.sameSession, false);
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const closureB = schemaShapedClosure({
      brandId: f5aBrand1,
      callId: "recording-call-id-not-sip-call-id",
      legId: f5aLegB,
    });
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
      priorPost: (post) => post(previous, "recording-events", closureA),
    });
    const res = await h.post(current, "recording-events", closureB);
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
});

for (const spec of [
  {
    name: "recording-events only wrong scope.legId",
    path: "recording-events",
    body: schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA }),
    requestKind: "recording_events",
  },
  {
    name: "recording-events only wrong scope.brandId",
    path: "recording-events",
    body: schemaShapedClosure({ brandId: f5aOtherBrand, legId: f5aLegB }),
    requestKind: "recording_events",
  },
  {
    name: "recording-events segment payload wrong legId",
    path: "recording-events",
    body: {
      kind: "segment",
      eventKey: "evt-seg-1",
      scope: {
        brandId: f5aBrand1,
        callId: "rec-call-1",
        recordingId: "rec-1",
        legId: f5aLegB,
      },
      payload: {
        brandId: f5aBrand1,
        callId: "rec-call-1",
        recordingId: "rec-1",
        legId: f5aLegA,
      },
    },
    requestKind: "recording_events",
  },
  {
    name: "recording-events finalized payload.scope wrong brandId",
    path: "recording-events",
    body: {
      kind: "finalized",
      eventKey: "evt-fin-1",
      scope: {
        brandId: f5aBrand1,
        callId: "rec-call-1",
        recordingId: "rec-1",
        legId: f5aLegB,
      },
      payload: {
        scope: {
          brandId: f5aOtherBrand,
          callId: "rec-call-1",
          recordingId: "rec-1",
          legId: f5aLegB,
        },
      },
    },
    requestKind: "recording_events",
  },
  {
    name: "pbx-recorded-disclosure matching carrierChannelId but wrong carrierLegId",
    path: "pbx-recorded-disclosure",
    body: schemaShapedDisclosure("current-leg", f5aLegA),
    requestKind: "recorded_disclosure",
  },
  {
    name: "pbx-booking-readback-evidence matching carrierChannelId but wrong carrierLegId",
    path: "pbx-booking-readback-evidence",
    body: { carrierChannelId: "current-leg", carrierLegId: f5aLegA },
    requestKind: "booking_control",
  },
  {
    name: "pbx-handoff-carrier-close top-level wrong carrierLegId",
    path: "pbx-handoff-carrier-close",
    body: { carrierChannelId: "current-leg", carrierLegId: f5aLegA },
    requestKind: "handoff",
  },
  {
    name: "pbx-handoff-carrier-close recovery wrong carrierLegId",
    path: "pbx-handoff-carrier-close",
    body: {
      carrierChannelId: "current-leg",
      carrierLegId: f5aLegB,
      recovery: { carrierChannelId: "current-leg", carrierLegId: f5aLegA },
    },
    requestKind: "handoff",
  },
]) {
  test("F5a: rejects " + spec.name, async (t) => {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(
      s,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
    );
    assertNoF5aSecrets(s.voiceApiSource);
  });
}

test("F5a: positive controls forward matching disclosure and tolerate omitted optional admission fields", async (t) => {
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    const res = await h.post(
      current,
      "pbx-recorded-disclosure",
      schemaShapedDisclosure("current-leg", f5aLegB),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: () => ({ sessionId: current }),
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    const r1 = await h.post(
      current,
      "recording-events",
      schemaShapedClosure({ brandId: f5aOtherBrand, legId: f5aLegA }),
    );
    const r2 = await h.post(
      current,
      "pbx-recorded-disclosure",
      schemaShapedDisclosure("current-leg", f5aLegA),
    );
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    assert.equal(h.stats().forwarded, 2);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

test("F5a: same-channel re-admission accepts identical carrierLegId/brandId and rejects conflicts", async (t) => {
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await h.admit("current-leg");
    const res = await h.post(
      current,
      "recording-events",
      schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegB }),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
  for (const second of [
    { sessionId: current, brandId: f5aBrand1, carrierLegId: f5aLegA },
    { sessionId: current, brandId: f5aOtherBrand, carrierLegId: f5aLegB },
  ]) {
    let calls = 0;
    const h = await runBindingIntegrityScenario(t, {
      admitReply: () =>
        ++calls === 1
          ? { sessionId: current, brandId: f5aBrand1, carrierLegId: f5aLegB }
          : second,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, "events", {}),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(s, {
      ...EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
      ordinal: 3,
    });
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5b: trailing-slash tool-executions and extra segment reject before tool observation", async (t) => {
  for (const spec of [
    {
      path: "tool-executions/",
      body: (h) =>
        schemaShapedToolConfirm(
          unrelated,
          h.observeWire("respond_to_confirmation"),
        ),
    },
    {
      path: "tool-executions",
      body: (h) =>
        schemaShapedToolConfirm(
          unrelated,
          h.observeWire("respond_to_confirmation"),
        ),
    },
    {
      path: "tool-executions/extra",
      body: (h) =>
        schemaShapedToolConfirm(
          current,
          h.observeWire("respond_to_confirmation"),
        ),
    },
  ]) {
    let readCallCount = 0;
    const h = await runBindingIntegrityScenario(t, {
      readCall: async () => {
        readCallCount++;
        throw Error("must not read call on rejected tool-executions route");
      },
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    h.connectProvider();
    const before = h.stats();
    await assert.rejects(
      h.post(current, spec.path, spec.body(h)),
      (err) => err.code === "trigger_source_error",
    );
    assert.equal(readCallCount, 0);
    const s = h.stats();
    assert.equal(s.played - before.played, 0);
    assert.equal(s.commands - before.commands, 0);
    assertCleanRejectionNoToolEffects(
      { ...s, played: 0, commands: 0 },
      {
        ...EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
        stage: "ready",
        sinceLastEventMs: 0,
      },
    );
  }
});

test("F5b: trailing-slash PBX and recording routes reject body identity contradictions", async (t) => {
  for (const spec of [
    {
      path: "pbx-recorded-disclosure/",
      body: schemaShapedDisclosure("other-leg", f5aLegB),
      requestKind: "recorded_disclosure",
    },
    {
      path: "pbx-recorded-disclosure/",
      body: schemaShapedDisclosure("current-leg", f5aLegA),
      requestKind: "recorded_disclosure",
    },
    {
      path: "recording-events/",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA }),
      requestKind: "recording_events",
    },
  ]) {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(
      s,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5b: positive controls forward valid trailing-slash tool-executions, disclosure, and recording-events and detect confirm toolCall route", async (t) => {
  assert.equal(
    isToolExecutionRoute(
      "http://127.0.0.1:1/api/callcenter/voice/sessions/s/tool-executions/",
      { method: "POST" },
    ),
    true,
  );
  assert.equal(
    isToolExecutionRoute(
      "http://127.0.0.1:1/api/callcenter/voice/sessions/s/tool-executions",
      { method: "POST" },
    ),
    true,
  );
  assert.equal(
    isToolExecutionRoute(
      "http://127.0.0.1:1/api/callcenter/voice/sessions/s/tool-executions/extra",
      { method: "POST" },
    ),
    true,
  );
  assert.equal(
    isToolExecutionRoute(
      "http://127.0.0.1:1/api/callcenter/voice/sessions/s/tool-executions/",
      { method: "GET" },
    ),
    false,
  );
  assert.equal(
    isToolExecutionRoute(
      "http://127.0.0.1:1/api/callcenter/voice/sessions/s/events/",
      { method: "POST" },
    ),
    false,
  );
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    h.connectProvider();
    const wireId = h.observeWire("respond_to_confirmation");
    const r1 = await h.post(
      current,
      "tool-executions/",
      schemaShapedToolConfirm(current, wireId),
    );
    const r2 = await h.post(
      current,
      "pbx-recorded-disclosure/",
      schemaShapedDisclosure("current-leg", f5aLegB),
    );
    const r3 = await h.post(
      current,
      "recording-events/",
      schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegB }),
    );
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    assert.equal(r3.statusCode, 201);
    assert.equal(h.stats().forwarded, 3);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
  {
    let readCallCount = 0;
    const api = triggerApi({
      context: { plan: { ending: "hangup" }, hashId: () => "h", trace: {} },
      line: { observeFetch: (f) => f },
      healthy() {},
      trigger: { commands: () => [] },
      readCall: async () => {
        readCallCount++;
        return null;
      },
      onFailure() {},
    });
    await assert.rejects(
      api.observe(
        "http://127.0.0.1:1/api/callcenter/voice/sessions/s/tool-executions/",
        {
          method: "POST",
          body: JSON.stringify(schemaShapedToolConfirm("s", "w1")),
        },
        async () => ({
          statusCode: 200,
          body: Buffer.from(JSON.stringify({ data: {} })),
        }),
      ),
      (err) => err.code === "unbound_trigger_receipt",
    );
    assert.equal(readCallCount, 1);
  }
});

// ---------------------------------------------------------------------------
// F5c: tool-executions trustedContext.confirmationUtterance.callerLegId
// (per contract, callerLegId here is voiceSessionId, NOT carrier_leg_id).
// ---------------------------------------------------------------------------

function schemaShapedToolConfirmWithUtterance(
  sessionId,
  providerCallId,
  confirmationCallerLegId,
) {
  const body = schemaShapedToolConfirm(sessionId, providerCallId);
  if (confirmationCallerLegId !== undefined) {
    body.trustedContext.confirmationUtterance = {
      requestId: randomUUID(),
      providerResponseId: body.trustedContext.providerResponseId,
      providerItemId: "item1",
      providerCallId: body.trustedContext.providerCallId,
      sourceUtteranceRef: body.trustedContext.sourceUtteranceRefs[0],
      callerLegId: confirmationCallerLegId,
      confirmationId: "first",
      startedAfterPlaybackSeq: 1,
      playbackGeneration: 1,
      echoFiltered: true,
    };
  }
  return body;
}

function makeSpeechConsentPayload(callerLegId) {
  return {
    sourceEventId: "speech-consent:rc_evt_1",
    occurredAt: "2026-12-30T10:00:01.000Z",
    sequence: 2,
    mediaEpoch: 0,
    eventType: "recording_consent_received",
    payload: {
      noticeSourceEventId: "notice-1",
      method: "speech_llm",
      consentPurpose: "recording_disclosure",
      granted: true,
      sourceUtteranceRef: "rc_evt_1",
      inputItemId: "item_1",
      callerLegId,
      inputSequence: 1,
      startedAfterPlaybackSeq: 1,
      echoFiltered: true,
      timingSource: "speech_utterance",
      replay: false,
    },
  };
}

function makeCapabilityBody(voiceSessionId) {
  return {
    voiceSessionId,
    resourceScopeId: "scope",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute"],
  };
}

function makeRecordingQueryBody(brandId, legId) {
  return {
    scope: schemaShapedClosure({ brandId, legId }).scope,
    snapshotHash: "a".repeat(64),
    readbackPlaybackId: "first",
    mediaEpoch: 0,
  };
}

test("F5c: tool-executions rejects mismatched or malformed confirmationUtterance.callerLegId with and without trailing slash", async (t) => {
  for (const spec of [
    { name: "unrelated no slash", path: "tool-executions", leg: unrelated },
    { name: "unrelated trailing slash", path: "tool-executions/", leg: unrelated },
    { name: "previous session", path: "tool-executions", leg: previous },
    { name: "carrierLegId conflation", path: "tool-executions", leg: f5aLegB },
    { name: "empty string", path: "tool-executions", leg: "" },
    { name: "non-string", path: "tool-executions", leg: 123 },
    { name: "null utterance", path: "tool-executions", rawNull: true },
  ]) {
    let readCallCount = 0;
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
      readCall: async () => {
        readCallCount++;
        throw Error("must not read call on rejected confirmationUtterance");
      },
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    h.connectProvider();
    const wireId = h.observeWire("respond_to_confirmation");
    const body = spec.rawNull
      ? (() => {
          const b = schemaShapedToolConfirm(current, wireId);
          b.trustedContext.confirmationUtterance = null;
          return b;
        })()
      : schemaShapedToolConfirmWithUtterance(current, wireId, spec.leg);
    const before = h.stats();
    await assert.rejects(
      h.post(current, spec.path, body),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    assert.equal(readCallCount, 0, spec.name);
    const s = h.stats();
    assert.equal(s.played - before.played, 0, spec.name);
    assert.equal(s.commands - before.commands, 0, spec.name);
    assertCleanRejectionNoToolEffects(
      { ...s, played: 0, commands: 0 },
      {
        ...EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
        stage: "ready",
        sinceLastEventMs: 0,
      },
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5c: foreign route with current confirmationUtterance.callerLegId reports unknown contradiction", async (t) => {
  const h = await runBindingIntegrityScenario(t, {
    admitReply: f5aAdmitReply,
  });
  h.stasis();
  h.bridge();
  await h.admit("current-leg");
  h.connectProvider();
  const wireId = h.observeWire("respond_to_confirmation");
  const body = schemaShapedToolConfirmWithUtterance(unrelated, wireId, current);
  const before = h.stats();
  await assert.rejects(
    h.post(unrelated, "tool-executions", body),
    (err) => err.code === "trigger_source_error",
  );
  const s = h.stats();
  assert.equal(s.played - before.played, 0);
  assert.equal(s.commands - before.commands, 0);
  assertCleanRejectionNoToolEffects(
    { ...s, played: 0, commands: 0 },
    {
      ...EXPECTED_F5_SESSION_READY_UNKNOWN("tool_executions"),
      stage: "ready",
      sinceLastEventMs: 0,
    },
  );
  assertNoF5aSecrets(s.voiceApiSource);
});

test("F5c: positive controls forward matching confirmationUtterance.callerLegId (distinct from carrier_leg_id) and omitted optional utterance", async (t) => {
  const h = await runBindingIntegrityScenario(t, {
    admitReply: f5aAdmitReply,
  });
  h.stasis();
  h.bridge();
  await h.admit("current-leg");
  h.connectProvider();
  const r1 = await h.post(
    current,
    "tool-executions",
    schemaShapedToolConfirmWithUtterance(
      current,
      h.observeWire("respond_to_confirmation"),
      current,
    ),
  );
  const r2 = await h.post(
    current,
    "tool-executions/",
    schemaShapedToolConfirmWithUtterance(
      current,
      h.observeWire("respond_to_confirmation"),
      current,
    ),
  );
  const r3 = await h.post(
    current,
    "tool-executions",
    schemaShapedToolConfirmWithUtterance(
      current,
      h.observeWire("respond_to_confirmation"),
      undefined,
    ),
  );
  assert.equal(r1.statusCode, 201);
  assert.equal(r2.statusCode, 201);
  assert.equal(r3.statusCode, 201);
  assert.equal(h.stats().forwarded, 3);
  assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  assert.equal(h.stats().voiceApiSource, undefined);
});

test("F5c: R09 confirmation rejects mismatched confirmationUtterance.callerLegId before held/commit/hangup and preserves valid/omitted controls", async (t) => {
  const baseLibrary = await loadScenarioTriggers({ candidateSha, env: {} });
  const requestTurns = (await baseLibrary.prepare("VA-R09")).turns;
  const fixtureListening = { paraformer: 11, sense_voice: 11, paddings: 11 };
  const r09Library = await loadTriggers({
    env: {},
    audioRoot: standInAudio(t, (manifest) => {
      for (const c of manifest.clips) c.listening = fixtureListening;
      manifest.corpus_listening = Object.fromEntries(
        requestTurns.map((c) => [c.pcmu_sha256, fixtureListening]),
      );
    }),
  });
  const apiRoot = "http://127.0.0.1/api/callcenter/voice/";
  const conn = digestBytes("connection");
  const settle = () => new Promise(setImmediate);

  async function runR09(confirmationCallerLegId, sid = "s") {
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
      for (const item of [...alarms]) {
        if (item.at <= ms) {
          alarms.delete(item);
          item.wake();
        }
      }
    };
    const ctx = await prepareScenario({ library: r09Library, id: "VA-R09", clock });
    const controller = new AbortController();
    const sent = [];
    let frame,
      hangups = 0,
      wire = 0;
    const dialog = createScenarioCall(ctx, {
      signal: controller.signal,
      timeoutMs: 5000,
      handoff: { queueId: "queue", ringTimeoutMs: 20000 },
      makeUa({ onFrame }) {
        frame = (type, fields = {}) => onFrame({ type, atMs: ms, ...fields });
        return {
          dial() {},
          play(media) {
            sent.push(media.transcoded_sha256);
          },
          hangup() {
            hangups++;
          },
        };
      },
      judge: ({ key }) => key,
      readReceipt: async ({ operationRef }) => ({
        operationRef,
        receiptId: "receipt",
      }),
    });
    const { line } = dialog;
    const trigger = dialog.start();
    const apiCall = (path, body, result) =>
      line.observeFetch(async () => formalReply(result))(apiRoot + path, {
        method: "POST",
        body: JSON.stringify(body),
      });
    const makeReq = (name, args) => {
      const providerCallId = String(++wire);
      line.observeProvider({
        event_type: "arguments_complete",
        provider: "openai",
        connection_sha256: conn,
        call_id_sha256: digestBytes(providerCallId),
        tool_name: name,
      });
      return {
        toolCall: { name, args },
        trustedContext: {
          voiceSessionId: sid,
          providerCallId,
          providerConnectionGeneration: 1,
        },
      };
    };
    const tool = (name, args, data) =>
      apiCall(`sessions/${sid}/tool-executions`, makeReq(name, args), {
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
    const prompt = async () => {
      frame("speech_started", { id: ++wire, atMs: ms });
      step();
      frame("speech_ended", { id: wire, audio: {} });
      await settle();
    };
    try {
      frame("calling", { callId: ctx.callId });
      const channel = { id: "channel", protocol_id: ctx.callId };
      ari("StasisStart", { channel });
      frame("answered", { status: 200 });
      ari("ChannelEnteredBridge", { channel, bridge: { id: "bridge" } });
      frame("rtp", { direction: "ua_to_pbx_rtp" });
      await apiCall(
        "pbx/admissions",
        { providerCallId: channel.id },
        { sessionId: sid },
      );
      line.observeProvider({
        event_type: "provider_connected",
        provider: "openai",
        connection_sha256: conn,
      });
      played();
      const prevSent = sent.length;
      await tool(
        "prepare_booking",
        {},
        {
          effect: "create_booking",
          proposal_ref: "first",
          operation_ref: "op-first",
        },
      );
      await tool(
        "present_confirmation",
        { proposal_ref: "first" },
        {
          proposal_ref: "first",
          proposal_version: 1,
          confirmation_id: "first",
          readback_playback_id: "play-first",
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      );
      await prompt();
      await apiCall(
        `sessions/${sid}/confirmations/first/readback-completed`,
        {},
        { armed: true, playbackGeneration: wire },
      );
      if (sent.length > prevSent) played();

      const stored = {
        sessionId: sid,
        receiptId: "receipt",
        receiptStatus: "succeeded",
        orderId: "order",
        operationRef: "op-first",
        proposalRef: "first",
        confirmationState: "consumed",
        carrierLegId: "leg",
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
      const held = Promise.withResolvers();
      let enteredHeld = false;
      let forwarded = 0;
      let failed = false;
      const api = triggerApi({
        context: ctx,
        line,
        healthy: dialog.healthy,
        trigger,
        readCall: async () => stored,
        wait: async (check, code) => {
          enteredHeld = true;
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
      const baseReq = makeReq("respond_to_confirmation", {
        proposal_ref: "first",
        decision: "confirm",
      });
      const body = {
        toolCall: baseReq.toolCall,
        trustedContext: {
          voiceSessionId: sid,
          resourceScopeId: "scope-r09",
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: 1,
          providerConnectionGeneration:
            baseReq.trustedContext.providerConnectionGeneration,
          providerResponseId: "resp-r09",
          providerCallId: baseReq.trustedContext.providerCallId,
          executionRef: "exec-r09",
          sourceUtteranceRefs: ["utt-r09"],
          inputEpoch: 1,
          lastProcessedInputSequence: 1,
          ...(confirmationCallerLegId !== undefined
            ? {
                confirmationUtterance: {
                  requestId: randomUUID(),
                  providerResponseId: "resp-r09",
                  providerItemId: "item1",
                  providerCallId: baseReq.trustedContext.providerCallId,
                  sourceUtteranceRef: "utt-r09",
                  callerLegId: confirmationCallerLegId,
                  confirmationId: "first",
                  startedAfterPlaybackSeq: 1,
                  playbackGeneration: 1,
                  echoFiltered: true,
                },
              }
            : {}),
        },
      };
      const beforeDecided = line
        .recording()
        .filter((e) => e.type === "confirmation_decided").length;
      const beforeReceipt = line
        .recording()
        .filter((e) => e.type === "receipt_committed").length;
      const sendConfirm = () =>
        api.observe(
          apiRoot + `sessions/${sid}/tool-executions`,
          { method: "POST", body: JSON.stringify(body) },
          async () => {
            forwarded++;
            return {
              statusCode: 200,
              body: Buffer.from(JSON.stringify({ data })),
            };
          },
        );
      if (confirmationCallerLegId === unrelated) {
        await assert.rejects(
          sendConfirm(),
          (err) => err.code === "trigger_source_error",
        );
        assert.equal(enteredHeld, false);
        assert.equal(forwarded, 0);
        assert.equal(hangups, 0);
        assert.equal(failed, true);
        assert.equal(
          line.recording().filter((e) => e.type === "confirmation_decided")
            .length,
          beforeDecided,
        );
        assert.equal(
          line.recording().filter((e) => e.type === "receipt_committed").length,
          beforeReceipt,
        );
        assert.equal(ctx.trace.voiceApiSource.category, "unknown");
        assert.equal(ctx.trace.voiceApiSource.requestKind, "tool_executions");
        assertNoF5aSecrets(ctx.trace.voiceApiSource);
      } else {
        const pending = sendConfirm();
        await held.promise;
        assert.equal(hangups, 1);
        step();
        frame("ended", { status: 200 });
        await pending;
        assert.equal(forwarded, 1);
        assert.equal(failed, false);
        assert.ok(
          line.recording().some((e) => e.type === "confirmation_decided"),
        );
        assert.ok(line.recording().some((e) => e.type === "receipt_committed"));
      }
    } finally {
      controller.abort();
      dialog.hangup();
      await trigger.done;
    }
  }

  await runR09(unrelated, "s-r09-mismatch");
  await runR09("s-r09-valid", "s-r09-valid");
  await runR09(undefined, "s-r09-omitted");
});

// ---------------------------------------------------------------------------
// F5d: pbx-recording-events speech_llm payload.callerLegId
// (per contract, callerLegId here is the admitted carrier_leg_id).
// ---------------------------------------------------------------------------

test("F5d: pbx-recording-events rejects contradictory payload.callerLegId in interleaved and single-call runs", async (t) => {
  for (const spec of [
    {
      name: "interleaved prior carrier leg",
      withPrior: true,
      path: "pbx-recording-events",
      callerLegId: f5aLegA,
    },
    {
      name: "interleaved prior carrier leg trailing slash",
      withPrior: true,
      path: "pbx-recording-events/",
      callerLegId: f5aLegA,
    },
    {
      name: "single-call wrong carrier leg",
      withPrior: false,
      path: "pbx-recording-events",
      callerLegId: f5aLegA,
    },
    {
      name: "sessionId conflation as callerLegId",
      withPrior: false,
      path: "pbx-recording-events",
      callerLegId: current,
    },
    {
      name: "empty callerLegId",
      withPrior: false,
      path: "pbx-recording-events",
      callerLegId: "",
    },
    {
      name: "non-string callerLegId",
      withPrior: false,
      path: "pbx-recording-events",
      callerLegId: 123,
    },
    {
      name: "extra path segment",
      withPrior: false,
      path: "pbx-recording-events/extra",
      callerLegId: f5aLegB,
      requestKind: "other_session_post",
    },
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: spec.withPrior,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.post(current, spec.path, makeSpeechConsentPayload(spec.callerLegId)),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind ?? "recording_events"),
      spec.name,
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5d: foreign route with current payload.callerLegId reports unknown contradiction, and omitted current carrierLegId still blocks prior leg", async (t) => {
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.post(
        previous,
        "pbx-recording-events",
        makeSpeechConsentPayload(f5aLegB),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.rejectionCount, 1);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(s.voiceApiSource.previousSessionMatch, null);
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) =>
        req.providerCallId === "old-leg"
          ? { sessionId: previous, brandId: f5aBrand1, carrierLegId: f5aLegA }
          : { sessionId: current },
    });
    await assert.rejects(
      h.post(current, "pbx-recording-events", makeSpeechConsentPayload(f5aLegA)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.rejectionCount, 1);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(s.voiceApiSource.requestKind, "recording_events");
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5d: positive controls forward matching speech_llm callerLegId, DTMF consent without callerLegId, and omitted admission carrierLegId", async (t) => {
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    const r1 = await h.post(
      current,
      "pbx-recording-events",
      makeSpeechConsentPayload(f5aLegB),
    );
    const r2 = await h.post(
      current,
      "pbx-recording-events/",
      makeSpeechConsentPayload(f5aLegB),
    );
    const r3 = await h.post(current, "pbx-recording-events", {
      sourceEventId: "dtmf:1",
      occurredAt: "2026-12-30T10:00:02.000Z",
      sequence: 3,
      mediaEpoch: 0,
      eventType: "recording_consent_received",
      payload: {
        noticeSourceEventId: "notice-1",
        digit: "1",
        durationMs: 120,
        asteriskId: "ast-1",
        timingSource: "provider",
        replay: false,
      },
    });
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    assert.equal(r3.statusCode, 201);
    assert.equal(h.stats().forwarded, 3);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: false,
      admitReply: () => ({ sessionId: current }),
    });
    const r1 = await h.post(
      current,
      "pbx-recording-events",
      makeSpeechConsentPayload(f5aLegB),
    );
    assert.equal(r1.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

// ---------------------------------------------------------------------------
// F7: top-level capabilities POST, session GET, and recording-confirmation-
// evidence/query POST cross-call replay rejection and controls.
// ---------------------------------------------------------------------------

test("F7: top-level POST capabilities rejects prior, unrelated, missing/malformed, extra-segment, and pre-stasis requests", async (t) => {
  for (const spec of [
    {
      name: "prior session replay",
      withPrior: true,
      path: "capabilities",
      body: makeCapabilityBody(previous),
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior session trailing slash",
      withPrior: true,
      path: "capabilities/",
      body: makeCapabilityBody(previous),
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "unrelated session",
      withPrior: true,
      path: "capabilities",
      body: makeCapabilityBody(unrelated),
      category: "bound_other_session",
      previousSessionMatch: false,
    },
    {
      name: "missing voiceSessionId",
      withPrior: false,
      path: "capabilities",
      body: { scopes: ["session_execute"] },
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "empty voiceSessionId",
      withPrior: false,
      path: "capabilities",
      body: makeCapabilityBody(""),
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "non-string voiceSessionId",
      withPrior: false,
      path: "capabilities",
      body: makeCapabilityBody(123),
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "null body",
      withPrior: false,
      path: "capabilities",
      body: null,
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "extra segment",
      withPrior: false,
      path: "capabilities/extra",
      body: makeCapabilityBody(current),
      category: "unknown",
      previousSessionMatch: null,
    },
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: spec.withPrior,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.equal(s.voiceApiSource.category, spec.category, spec.name);
    assert.equal(s.voiceApiSource.requestKind, "capability_issue", spec.name);
    assert.equal(
      s.voiceApiSource.previousSessionMatch,
      spec.previousSessionMatch,
      spec.name,
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runBindingIntegrityScenario(t, {
      initialNow: 118,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send("capabilities", makeCapabilityBody(current)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.voiceApiSource.category, "awaiting_stasis");
    assert.equal(s.voiceApiSource.requestKind, "capability_issue");
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    const res = await h.send("capabilities", makeCapabilityBody(current));
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

test("F7: GET sessions routes reject prior, unrelated, missing-session, and pre-stasis reads without parsing empty bodies", async (t) => {
  for (const spec of [
    {
      name: "prior getSession",
      path: `sessions/${encodeURIComponent(previous)}`,
      requestKind: "session_read",
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior getSession trailing slash",
      path: `sessions/${encodeURIComponent(previous)}/`,
      requestKind: "session_read",
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior getRecordingEvents",
      path: `sessions/${encodeURIComponent(previous)}/recording-events`,
      requestKind: "recording_events",
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior getDialogueSnapshotRestoration",
      path: `sessions/${encodeURIComponent(previous)}/dialogue-snapshot`,
      requestKind: "dialogue_snapshot",
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior readPbxBookingReceipt",
      path: `sessions/${encodeURIComponent(previous)}/pbx-booking-receipt`,
      requestKind: "booking_control",
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "unrelated getSession",
      path: `sessions/${encodeURIComponent(unrelated)}`,
      requestKind: "session_read",
      category: "bound_other_session",
      previousSessionMatch: false,
    },
    {
      name: "GET sessions/",
      path: "sessions/",
      requestKind: "session_read",
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "GET sessions",
      path: "sessions",
      requestKind: "session_read",
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "GET current recording-events/extra",
      path: `sessions/${encodeURIComponent(current)}/recording-events/extra`,
      requestKind: "session_read",
      category: "unknown",
      previousSessionMatch: null,
    },
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.get(spec.path),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.equal(s.voiceApiSource.category, spec.category, spec.name);
    assert.equal(s.voiceApiSource.requestKind, spec.requestKind, spec.name);
    assert.equal(
      s.voiceApiSource.previousSessionMatch,
      spec.previousSessionMatch,
      spec.name,
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    for (const path of [
      `sessions/${encodeURIComponent(current)}`,
      `sessions/${encodeURIComponent(current)}/`,
      `sessions/${encodeURIComponent(current)}/recording-events`,
      `sessions/${encodeURIComponent(current)}/dialogue-snapshot`,
      `sessions/${encodeURIComponent(current)}/pbx-booking-receipt`,
      `sessions/${encodeURIComponent(current)}/pbx-booking-receipts/conf-1`,
    ]) {
      assert.equal((await h.get(path)).statusCode, 201, path);
    }
    assert.equal(h.stats().forwarded, 6);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

test("F7: POST recording-confirmation-evidence/query checks carrier_leg_id and brand_id, ignores SIP Call-ID, and preserves non-interference routes", async (t) => {
  for (const spec of [
    {
      name: "prior leg replay",
      path: "recording-confirmation-evidence/query",
      body: makeRecordingQueryBody(f5aBrand1, f5aLegA),
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "prior leg trailing slash",
      path: "recording-confirmation-evidence/query/",
      body: makeRecordingQueryBody(f5aBrand1, f5aLegA),
      category: "bound_other_session",
      previousSessionMatch: true,
    },
    {
      name: "unrelated leg",
      path: "recording-confirmation-evidence/query",
      body: makeRecordingQueryBody(
        f5aBrand1,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ),
      category: "bound_other_session",
      previousSessionMatch: false,
    },
    {
      name: "prior leg wrong brand",
      path: "recording-confirmation-evidence/query",
      body: makeRecordingQueryBody(f5aOtherBrand, f5aLegA),
      category: "bound_other_session",
      previousSessionMatch: null,
    },
    {
      name: "current leg wrong brand",
      path: "recording-confirmation-evidence/query",
      body: makeRecordingQueryBody(f5aOtherBrand, f5aLegB),
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "missing scope",
      path: "recording-confirmation-evidence/query",
      body: { snapshotHash: "a".repeat(64) },
      category: "unknown",
      previousSessionMatch: null,
    },
    {
      name: "extra segment",
      path: "recording-confirmation-evidence/query/extra",
      body: makeRecordingQueryBody(f5aBrand1, f5aLegB),
      category: "unknown",
      previousSessionMatch: null,
    },
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.equal(s.voiceApiSource.category, spec.category, spec.name);
    assert.equal(
      s.voiceApiSource.requestKind,
      "recording_confirmation_query",
      spec.name,
    );
    assert.equal(
      s.voiceApiSource.previousSessionMatch,
      spec.previousSessionMatch,
      spec.name,
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runBindingIntegrityScenario(t, {
      initialNow: 118,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, f5aLegB),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.voiceApiSource.category, "awaiting_stasis");
    assert.equal(
      s.voiceApiSource.requestKind,
      "recording_confirmation_query",
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) =>
        req.providerCallId === "old-leg"
          ? { sessionId: previous, brandId: f5aBrand1, carrierLegId: f5aLegA }
          : { sessionId: current },
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, f5aLegA),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(
      s.voiceApiSource.requestKind,
      "recording_confirmation_query",
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    const r1 = await h.send(
      "recording-confirmation-evidence/query",
      makeRecordingQueryBody(f5aBrand1, f5aLegB),
    );
    const r2 = await h.send("pbx/call-authority/verify", {
      token: "opaque-bearer-not-parsed",
      operation: "admit",
    });
    const r3 = await h.send("pbx-carrier-recovery", {
      instance: { id: "inst-1" },
      afterHandoffId: null,
    });
    assert.equal(r1.statusCode, 201);
    assert.equal(r2.statusCode, 201);
    assert.equal(r3.statusCode, 201);
    assert.equal(h.stats().forwarded, 3);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
});

// ---------------------------------------------------------------------------
// Round 8 — F7 (recording query requires positive current carrier_leg_id) and
// F5 (events.legId and other-channel admitted carrier_leg_id checks).
// ---------------------------------------------------------------------------

function makeControlEventCommand(legId) {
  const base = {
    source: "voice_media_worker",
    sourceEventId: "event-local-test",
    occurredAt: "2026-12-30T10:00:00.000Z",
    sequence: 1,
    mediaEpoch: 0,
    eventType: "speech_start",
  };
  return legId === undefined ? base : { ...base, legId };
}

test("F7 (Round 8): recording-confirmation-evidence/query requires positive current carrier_leg_id", async (t) => {
  const missingLegAdmit = () => ({
    sessionId: current,
    brandId: f5aBrand1,
    recordingEligible: false,
  });
  for (const path of [
    "recording-confirmation-evidence/query",
    "recording-confirmation-evidence/query/",
  ]) {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: missingLegAdmit,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.send(path, makeRecordingQueryBody(f5aBrand1, f5aLegC)),
      (err) => err.code === "trigger_source_error",
      path,
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(
      s,
      EXPECTED_F5_SESSION_READY_UNKNOWN("recording_confirmation_query"),
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) =>
        req.providerCallId === "old-leg"
          ? { sessionId: previous, brandId: f5aBrand1, carrierLegId: f5aLegA }
          : { sessionId: current, brandId: f5aBrand1, recordingEligible: false },
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, f5aLegC),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.equal(s.rejectionCount, 1);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN("recording_confirmation_query"),
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    // Positive control: carrierLegId present without brandId still forwards matching leg.
    const h = await runBindingIntegrityScenario(t, {
      admitReply: () => ({ sessionId: current, carrierLegId: f5aLegB }),
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    const res = await h.send(
      "recording-confirmation-evidence/query",
      makeRecordingQueryBody(f5aBrand1, f5aLegB),
    );
    assert.equal(res.statusCode, 201);
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    assert.equal(h.stats().voiceApiSource, undefined);
  }
});

test("F5 (Round 8): events rejects prior legId, malformed body, and extra segment while preserving multi-leg controls", async (t) => {
  const cmdA = makeControlEventCommand(f5aLegA);
  for (const path of ["events", "events/"]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
      priorPost: (post) => post(previous, "events", cmdA),
    });
    await assert.rejects(
      h.post(current, path, cmdA),
      (err) => err.code === "trigger_source_error",
      path,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, path);
    assert.equal(s.played, 0, path);
    assert.equal(s.commands, 0, path);
    assert.equal(s.rejectionCount, 1, path);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, path);
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
      path,
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  for (const spec of [
    {
      name: "empty legId",
      path: "events",
      body: makeControlEventCommand(""),
      requestKind: "events",
    },
    {
      name: "non-string legId",
      path: "events",
      body: makeControlEventCommand(123),
      requestKind: "events",
    },
    {
      name: "null body",
      path: "events",
      body: null,
      requestKind: "events",
    },
    {
      name: "extra segment",
      path: "events/extra",
      body: makeControlEventCommand(f5aLegB),
      requestKind: "other_session_post",
    },
  ]) {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: f5aAdmitReply,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(
      s,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
    );
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
      priorPost: (post) => post(previous, "events", cmdA),
    });
    await assert.rejects(
      h.post(previous, "events", makeControlEventCommand(f5aLegB)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.equal(s.rejectionCount, 1);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(s.voiceApiSource.previousSessionMatch, null);
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
      priorPost: (post) => post(previous, "events", cmdA),
    });
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(f5aLegB)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events/", makeControlEventCommand(f5aLegB)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(undefined)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(null)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(f5aLegD)))
        .statusCode,
      201,
    );
    assert.equal(h.stats().forwarded, 5);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    await assert.rejects(
      h.post(previous, "events", cmdA),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 5);
    assert.equal(s.voiceApiSource.category, "bound_other_session");
    assert.equal(s.voiceApiSource.previousSessionMatch, true);
    assert.equal(s.voiceApiSource.sameSession, false);
    assertNoF5aSecrets(s.voiceApiSource);
  }
});

test("F5 (Round 8): rejects carrier_leg_id bound to another admitted channel when current omits carrierLegId", async (t) => {
  const admitMissingCurrentWithOldLeg = (req) =>
    req.providerCallId === "old-leg"
      ? f5aAdmitReply(req)
      : { sessionId: current, brandId: f5aBrand1, recordingEligible: false };
  const cmdA = makeControlEventCommand(f5aLegA);
  for (const spec of [
    {
      name: "pbx-recording-events",
      path: "pbx-recording-events",
      body: makeSpeechConsentPayload(f5aLegA),
      requestKind: "recording_events",
    },
    {
      name: "pbx-recording-events/",
      path: "pbx-recording-events/",
      body: makeSpeechConsentPayload(f5aLegA),
      requestKind: "recording_events",
    },
    {
      name: "recording-events",
      path: "recording-events",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA }),
      requestKind: "recording_events",
    },
    {
      name: "recording-events/",
      path: "recording-events/",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegA }),
      requestKind: "recording_events",
    },
    {
      name: "pbx-recorded-disclosure",
      path: "pbx-recorded-disclosure",
      body: schemaShapedDisclosure("current-leg", f5aLegA),
      requestKind: "recorded_disclosure",
    },
    {
      name: "pbx-recorded-disclosure/",
      path: "pbx-recorded-disclosure/",
      body: schemaShapedDisclosure("current-leg", f5aLegA),
      requestKind: "recorded_disclosure",
    },
    {
      name: "events",
      path: "events",
      body: cmdA,
      requestKind: "events",
    },
    {
      name: "events/",
      path: "events/",
      body: cmdA,
      requestKind: "events",
    },
    {
      name: "pbx-booking-readback-evidence",
      path: "pbx-booking-readback-evidence",
      body: { carrierChannelId: "current-leg", carrierLegId: f5aLegA },
      requestKind: "booking_control",
    },
    {
      name: "pbx-handoff-carrier-close",
      path: "pbx-handoff-carrier-close",
      body: { carrierChannelId: "current-leg", carrierLegId: f5aLegA },
      requestKind: "handoff",
    },
    {
      name: "reverse admit order events",
      path: "events",
      body: cmdA,
      requestKind: "events",
      reverseAdmit: true,
    },
  ]) {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: admitMissingCurrentWithOldLeg,
    });
    h.stasis();
    h.bridge();
    if (spec.reverseAdmit) {
      await h.admit("old-leg");
      await h.admit("current-leg");
    } else {
      await h.admit("current-leg");
      await h.admit("old-leg");
    }
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      spec.name,
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(s, {
      ...EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
      ordinal: 3,
    });
    assertNoF5aSecrets(s.voiceApiSource);
  }
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: admitMissingCurrentWithOldLeg,
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await h.admit("old-leg");
    assert.equal(
      (
        await h.post(
          current,
          "pbx-recording-events",
          makeSpeechConsentPayload(f5aLegB),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await h.post(
          current,
          "recording-events",
          schemaShapedClosure({ brandId: f5aBrand1, legId: f5aLegB }),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await h.post(
          current,
          "pbx-recorded-disclosure",
          schemaShapedDisclosure("current-leg", f5aLegB),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(f5aLegB)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(undefined)))
        .statusCode,
      201,
    );
    assert.equal(h.stats().forwarded, 5);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
    for (const [idx, leg] of [
      [8, f5aLegA],
      [9, f5aLegC],
    ]) {
      await assert.rejects(
        h.send(
          "recording-confirmation-evidence/query",
          makeRecordingQueryBody(f5aBrand1, leg),
        ),
        (err) => err.code === "trigger_source_error",
      );
      if (idx === 8) {
        const s = h.stats();
        assert.equal(s.voiceApiSource.category, "unknown");
        assert.equal(
          s.voiceApiSource.requestKind,
          "recording_confirmation_query",
        );
        assert.equal(s.voiceApiSource.ordinal, idx);
        assertNoF5aSecrets(s.voiceApiSource);
      }
    }
    assert.equal(h.stats().forwarded, 5);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 2 });
  }
});

// ---------------------------------------------------------------------------
// Round 9 — F5 UUID canonicalization for carrier_leg_id across all routes,
// while preserving non-UUID opaque leg semantics and F7 positive evidence.
// ---------------------------------------------------------------------------

function assertNoF5UuidSecrets(source) {
  assertNoF5aSecrets(source);
  const lowered = JSON.stringify(source).toLowerCase();
  for (const leg of [f5aLegA, f5aLegB, f5aLegC, f5aLegD]) {
    assert.equal(lowered.includes(leg.replace(/-/g, "")), false, `leaked compact ${leg}`);
  }
  for (const opaque of ["opaque-leg-a", "opaque-leg-b"]) {
    assert.equal(lowered.includes(opaque), false, `leaked ${opaque}`);
  }
}

test("F5 (Round 9): canonicalizes UUID carrier_leg_id across events, disclosure, recording, and PBX routes", async (t) => {
  const legAUpper = f5aLegA.toUpperCase();
  const legAMixed = "AaAaAaAa-aAaA-4AaA-8aAa-AaAaAaAaAaAa";
  const legABraced = `{${f5aLegA}}`;
  const legACompact = f5aLegA.replace(/-/g, "");
  const legATail8_4 = `${f5aLegA.slice(0, -4)}-${f5aLegA.slice(-4)}`;
  const legBUpper = f5aLegB.toUpperCase();

  const omitCurrentWithOldLeg = (req) =>
    req.providerCallId === "old-leg"
      ? f5aAdmitReply(req)
      : { sessionId: current, brandId: f5aBrand1, recordingEligible: false };

  const routeSpecs = (leg) => [
    {
      name: "events",
      path: "events",
      body: { ...makeControlEventCommand(leg), sourceEventId: "current-event-2" },
      requestKind: "events",
    },
    {
      name: "events/",
      path: "events/",
      body: { ...makeControlEventCommand(leg), sourceEventId: "current-event-2" },
      requestKind: "events",
    },
    {
      name: "pbx-recorded-disclosure",
      path: "pbx-recorded-disclosure",
      body: schemaShapedDisclosure("current-leg", leg),
      requestKind: "recorded_disclosure",
    },
    {
      name: "pbx-recorded-disclosure/",
      path: "pbx-recorded-disclosure/",
      body: schemaShapedDisclosure("current-leg", leg),
      requestKind: "recorded_disclosure",
    },
    {
      name: "pbx-recording-events",
      path: "pbx-recording-events",
      body: makeSpeechConsentPayload(leg),
      requestKind: "recording_events",
    },
    {
      name: "pbx-recording-events/",
      path: "pbx-recording-events/",
      body: makeSpeechConsentPayload(leg),
      requestKind: "recording_events",
    },
    {
      name: "recording-events",
      path: "recording-events",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: leg }),
      requestKind: "recording_events",
    },
    {
      name: "recording-events/",
      path: "recording-events/",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: leg }),
      requestKind: "recording_events",
    },
    {
      name: "pbx-booking-readback-evidence",
      path: "pbx-booking-readback-evidence",
      body: { carrierChannelId: "current-leg", carrierLegId: leg },
      requestKind: "booking_control",
    },
    {
      name: "pbx-handoff-carrier-close",
      path: "pbx-handoff-carrier-close",
      body: { carrierChannelId: "current-leg", carrierLegId: leg },
      requestKind: "handoff",
    },
  ];

  // 1. withPrior: true, bound current leg B, uppercase prior leg A across routes
  for (const spec of routeSpecs(legAUpper)) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      `prior bound upper ${spec.name}`,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
      spec.name,
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }

  // 2. withPrior: true, current omits carrierLegId, uppercase prior leg A across routes
  for (const spec of routeSpecs(legAUpper)) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: omitCurrentWithOldLeg,
    });
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      `prior omit upper ${spec.name}`,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
      spec.name,
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }

  // 3. withPrior: false + admit old-leg, current omits carrierLegId, uppercase old leg A across routes
  for (const spec of routeSpecs(legAUpper)) {
    const h = await runInterleavedScenario(t, {
      withPrior: false,
      admitReply: omitCurrentWithOldLeg,
    });
    await h.admit("old-leg");
    await assert.rejects(
      h.post(current, spec.path, spec.body),
      (err) => err.code === "trigger_source_error",
      `other-channel omit upper ${spec.name}`,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, spec.name);
    assert.equal(s.played, 0, spec.name);
    assert.equal(s.commands, 0, spec.name);
    assert.equal(s.rejectionCount, 1, spec.name);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, spec.name);
    assert.deepEqual(
      s.voiceApiSource,
      { ...EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind), ordinal: 3 },
      spec.name,
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }

  // 4. PG UUID encodings (mixed, braced, compact, tail-8+4) + reverse casing
  for (const [label, variant] of [
    ["mixed", legAMixed],
    ["braced", legABraced],
    ["compact", legACompact],
    ["tail-8-4", legATail8_4],
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: omitCurrentWithOldLeg,
    });
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand(variant)),
      (err) => err.code === "trigger_source_error",
      label,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0, label);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, label);
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
      label,
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) => ({
        sessionId: req.providerCallId === "old-leg" ? previous : current,
        brandId: f5aBrand1,
        carrierLegId: req.providerCallId === "old-leg" ? legAUpper : legBUpper,
      }),
    });
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand(f5aLegA)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }

  // 5. Cross-call admission reuse, two-channel shared UUID, and foreign route contradiction
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) => ({
        sessionId: req.providerCallId === "old-leg" ? previous : current,
        brandId: f5aBrand1,
        carrierLegId: req.providerCallId === "old-leg" ? f5aLegA : legAUpper,
      }),
    });
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand(undefined)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(
      s.voiceApiSource,
      EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
  {
    const h = await runBindingIntegrityScenario(t, {
      admitReply: (req) => ({
        sessionId: req.providerCallId === "other-leg" ? previous : current,
        brandId: f5aBrand1,
        carrierLegId: req.providerCallId === "other-leg" ? legBUpper : f5aLegB,
      }),
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await h.admit("other-leg");
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand(f5aLegB)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assertCleanRejectionNoToolEffects(s, {
      ...EXPECTED_F5_SESSION_READY_UNKNOWN("events"),
      ordinal: 3,
    });
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.post(previous, "events", makeControlEventCommand(legBUpper)),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(s.voiceApiSource.previousSessionMatch, null);
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
});

test("F5 (Round 9): preserves same-call UUID casing, multi-leg/omitted controls, non-UUID opaque legs, and F7 positive evidence", async (t) => {
  const legAUpper = f5aLegA.toUpperCase();
  const legBUpper = f5aLegB.toUpperCase();
  const legCUpper = f5aLegC.toUpperCase();
  const legDUpper = f5aLegD.toUpperCase();

  // 1. Same-call UUID casing, multi-leg, omitted/null, and same-channel re-admission
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(legBUpper)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(f5aLegD)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(legDUpper)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(undefined)))
        .statusCode,
      201,
    );
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(null)))
        .statusCode,
      201,
    );
    assert.equal(
      (
        await h.post(
          current,
          "pbx-recorded-disclosure",
          schemaShapedDisclosure("current-leg", legBUpper),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await h.post(
          current,
          "pbx-recording-events",
          makeSpeechConsentPayload(legBUpper),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await h.post(
          current,
          "recording-events",
          schemaShapedClosure({ brandId: f5aBrand1, legId: legBUpper }),
        )
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await h.send(
          "recording-confirmation-evidence/query",
          makeRecordingQueryBody(f5aBrand1, legBUpper),
        )
      ).statusCode,
      201,
    );
    assert.equal(h.stats().forwarded, 9);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }
  {
    let count = 0;
    const h = await runBindingIntegrityScenario(t, {
      admitReply: () => ({
        sessionId: current,
        brandId: f5aBrand1,
        carrierLegId: count++ === 0 ? f5aLegB : legBUpper,
      }),
    });
    h.stasis();
    h.bridge();
    await h.admit("current-leg");
    await h.admit("current-leg");
    assert.equal(
      (await h.post(current, "events", makeControlEventCommand(f5aLegB)))
        .statusCode,
      201,
    );
    assert.equal(h.stats().forwarded, 1);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }

  // 2. Non-UUID opaque legs & malformed UUID-like strings remain exact
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) => ({
        sessionId: req.providerCallId === "old-leg" ? previous : current,
        brandId: f5aBrand1,
        carrierLegId:
          req.providerCallId === "old-leg" ? "opaque-leg-a" : "opaque-leg-b",
      }),
    });
    for (const nonMatch of [
      "OPAQUE-LEG-A",
      `{${f5aLegA}`,
      f5aLegA.replace("-", "--"),
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa-aa",
    ]) {
      assert.equal(
        (await h.post(current, "events", makeControlEventCommand(nonMatch)))
          .statusCode,
        201,
        nonMatch,
      );
    }
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand("opaque-leg-a")),
      (err) => err.code === "trigger_source_error",
    );
    await assert.rejects(
      h.post(
        current,
        "pbx-recording-events",
        makeSpeechConsentPayload("OPAQUE-LEG-B"),
      ),
      (err) => err.code === "trigger_source_error",
    );
    assert.equal(h.stats().forwarded, 4);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 2 });
    assertNoF5UuidSecrets(h.stats().voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    for (const malformed of [
      `{${f5aLegA}`,
      f5aLegA.replace("-", "--"),
      "aaaaaaaaa-aaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]) {
      assert.equal(
        (await h.post(current, "events", makeControlEventCommand(malformed)))
          .statusCode,
        201,
        malformed,
      );
    }
    assert.equal(h.stats().forwarded, 3);
    assert.deepEqual(h.stats().foreign, { ari: 0, voiceApi: 0 });
  }

  // 3. F7 positive evidence preserved with UUID canonicalization
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) =>
        req.providerCallId === "old-leg"
          ? f5aAdmitReply(req)
          : { sessionId: current, brandId: f5aBrand1, recordingEligible: false },
    });
    for (const leg of [legBUpper, legCUpper]) {
      await assert.rejects(
        h.send(
          "recording-confirmation-evidence/query",
          makeRecordingQueryBody(f5aBrand1, leg),
        ),
        (err) => err.code === "trigger_source_error",
      );
    }
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 2 });
    assert.equal(s.voiceApiSource.category, "unknown");
    assert.equal(s.voiceApiSource.requestKind, "recording_confirmation_query");
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, legAUpper),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.equal(s.voiceApiSource.category, "bound_other_session");
    assert.equal(s.voiceApiSource.sameSessionVerifiable, true);
    assert.equal(s.voiceApiSource.sameSession, false);
    assert.equal(s.voiceApiSource.previousSessionMatch, true);
    assertNoF5UuidSecrets(s.voiceApiSource);
  }
});

// ---------------------------------------------------------------------------
// Round 10 — Restrict UUID equivalence to exact PostgreSQL `uuid` syntax so
// malformed hyphens and ASCII whitespace-padded IDs never act as positive
// same-call evidence or false prior-session matches.
// ---------------------------------------------------------------------------

test("F5/F7 (Round 10): restricts UUID equivalence to exact PG syntax so malformed/padded IDs never act as positive or prior-match evidence", async (t) => {
  const hexA = f5aLegA.replace(/-/g, "");
  const hexB = f5aLegB.replace(/-/g, "");
  const tail10_2 = (v) => `${v.slice(0, -2)}-${v.slice(-2)}`;
  const tail11_1 = (v) => `${v.slice(0, -1)}-${v.slice(-1)}`;
  const tail8_4 = (v) => `${v.slice(0, -4)}-${v.slice(-4)}`;
  const all4 = (hex) => hex.match(/.{4}/g).join("-");
  const wsChars = [9, 10, 11, 12, 13, 32].map((code) => ({
    label: `ws_${code}`,
    ch: String.fromCharCode(code),
  }));

  const expectedQueryBoundMismatch = (previousSessionMatch) => ({
    category: "bound_other_session",
    requestKind: "recording_confirmation_query",
    stage: "session_ready",
    carrierObserved: true,
    admissionState: "bound",
    sameSessionVerifiable: true,
    sameSession: false,
    previousSessionMatch,
    ordinal: 2,
    atMs: 563,
    sinceLastEventMs: 213,
    sinceLastFrameMs: 0,
    sinceCarrierStasisMs: 273,
  });

  const assertCleanInterleavedRejection = (s, expectedSource, label) => {
    assert.equal(s.rejectionCount, 1, label);
    assert.equal(s.forwarded, 0, label);
    assert.equal(s.played, 0, label);
    assert.equal(s.commands, 0, label);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 }, label);
    assert.deepEqual(s.voiceApiSource, expectedSource, label);
    assertNoF5UuidSecrets(s.voiceApiSource);
  };

  // 1. Invalid PG UUID forms of current leg B rejected on F7 query
  const invalidBQueryCases = [
    ["tail_10_2", tail10_2(f5aLegB)],
    ["tail_11_1", tail11_1(f5aLegB)],
    ...wsChars.flatMap(({ label, ch }) => [
      [`both_${label}`, `${ch}${f5aLegB}${ch}`],
      [`lead_${label}`, `${ch}${f5aLegB}`],
      [`trail_${label}`, `${f5aLegB}${ch}`],
    ]),
    ["space_in_brace", `{ ${f5aLegB} }`],
    ["urn_uuid", `urn:uuid:${f5aLegB}`],
    ["double_hyphen", f5aLegB.replace("-", "--")],
    ["unmatched_open_brace", `{${f5aLegB}`],
    ["unmatched_close_brace", `${f5aLegB}}`],
    ["double_brace", `{{${f5aLegB}}}`],
    ["lead_hyphen", `-${hexB}`],
    ["trail_hyphen", `${hexB}-`],
    ...[1, 2, 6, 10, 14, 18, 22, 26, 30, 31].map((pos) => [
      `hyphen_pos_${pos}`,
      `${hexB.slice(0, pos)}-${hexB.slice(pos)}`,
    ]),
  ];

  for (const [label, variant] of invalidBQueryCases) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, variant),
      ),
      (err) => err.code === "trigger_source_error",
      `query invalid B ${label}`,
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      expectedQueryBoundMismatch(false),
      `query invalid B ${label}`,
    );
  }

  // Invalid PG UUID forms of current leg B rejected across F5 session routes
  const invalidBSessionVariants = [
    ["tail_10_2", tail10_2(f5aLegB)],
    ["tail_11_1", tail11_1(f5aLegB)],
    ["space_padded", ` ${f5aLegB} `],
    ["tab_padded", `\t${f5aLegB}\t`],
    ["hyphen_pos_2", `${hexB.slice(0, 2)}-${hexB.slice(2)}`],
  ];
  const sessionRoutes = (leg) => [
    {
      name: "recording-events",
      path: "recording-events",
      body: schemaShapedClosure({ brandId: f5aBrand1, legId: leg }),
      requestKind: "recording_events",
    },
    {
      name: "pbx-recording-events",
      path: "pbx-recording-events",
      body: makeSpeechConsentPayload(leg),
      requestKind: "recording_events",
    },
    {
      name: "pbx-recorded-disclosure",
      path: "pbx-recorded-disclosure",
      body: schemaShapedDisclosure("current-leg", leg),
      requestKind: "recorded_disclosure",
    },
    {
      name: "pbx-booking-readback-evidence",
      path: "pbx-booking-readback-evidence",
      body: { carrierChannelId: "current-leg", carrierLegId: leg },
      requestKind: "booking_control",
    },
    {
      name: "pbx-handoff-carrier-close",
      path: "pbx-handoff-carrier-close",
      body: { carrierChannelId: "current-leg", carrierLegId: leg },
      requestKind: "handoff",
    },
  ];
  for (const [label, variant] of invalidBSessionVariants) {
    for (const spec of sessionRoutes(variant)) {
      const h = await runInterleavedScenario(t, {
        withPrior: true,
        admitReply: f5aAdmitReply,
      });
      await assert.rejects(
        h.post(current, spec.path, spec.body),
        (err) => err.code === "trigger_source_error",
        `${spec.name} invalid B ${label}`,
      );
      const s = h.stats();
      assertCleanInterleavedRejection(
        s,
        EXPECTED_F5_SESSION_READY_UNKNOWN(spec.requestKind),
        `${spec.name} invalid B ${label}`,
      );
    }
  }

  // 2. Positive controls for exact PG-valid UUID representations of current leg B
  const validBVariants = [
    ["exact", f5aLegB],
    ["upper", f5aLegB.toUpperCase()],
    ["braced", `{${f5aLegB}}`],
    ["compact", hexB],
    ["braced_compact", `{${hexB}}`],
    ["tail_8_4", tail8_4(f5aLegB)],
    ["all_4", all4(hexB)],
    ...[4, 8, 12, 16, 20, 24, 28].map((pos) => [
      `hyphen_pos_${pos}`,
      `${hexB.slice(0, pos)}-${hexB.slice(pos)}`,
    ]),
  ];
  for (const [label, variant] of validBVariants) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    assert.equal(
      (
        await h.send(
          "recording-confirmation-evidence/query",
          makeRecordingQueryBody(f5aBrand1, variant),
        )
      ).statusCode,
      201,
      `valid query B ${label}`,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 1, label);
    assert.equal(s.played, 0, label);
    assert.equal(s.commands, 0, label);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 }, label);
    assert.equal(s.voiceApiSource, undefined, label);
  }
  for (const [label, variant] of [
    ["exact", f5aLegB],
    ["tail_8_4", tail8_4(f5aLegB)],
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    assert.equal(
      (
        await h.post(
          current,
          "recording-events",
          schemaShapedClosure({ brandId: f5aBrand1, legId: variant }),
        )
      ).statusCode,
      201,
      `recording-events ${label}`,
    );
    assert.equal(
      (
        await h.post(
          current,
          "pbx-recording-events",
          makeSpeechConsentPayload(variant),
        )
      ).statusCode,
      201,
      `pbx-recording-events ${label}`,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 2, label);
    assert.equal(s.played, 0, label);
    assert.equal(s.commands, 0, label);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 }, label);
    assert.equal(s.voiceApiSource, undefined, label);
  }

  // 3. Prior-session diagnostic isolation (previousSessionMatch) on query
  const priorTrueCases = [
    ["exact_A", f5aLegA],
    ["upper_A", f5aLegA.toUpperCase()],
    ["braced_A", `{${f5aLegA}}`],
    ["compact_A", hexA],
    ["tail_8_4_A", tail8_4(f5aLegA)],
  ];
  for (const [label, variant] of priorTrueCases) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, variant),
      ),
      (err) => err.code === "trigger_source_error",
      `prior true ${label}`,
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      expectedQueryBoundMismatch(true),
      `prior true ${label}`,
    );
  }

  const priorFalseCases = [
    ["unrelated_C", f5aLegC],
    ["tail_10_2_A", tail10_2(f5aLegA)],
    ["tail_11_1_A", tail11_1(f5aLegA)],
    ["space_padded_A", ` ${f5aLegA} `],
    ["tab_padded_A", `\t${f5aLegA}\t`],
    ["newline_padded_A", `\n${f5aLegA}\n`],
    ["space_in_brace_A", `{ ${f5aLegA} }`],
    ["hyphen_pos_2_A", `${hexA.slice(0, 2)}-${hexA.slice(2)}`],
    ["hyphen_pos_6_A", `${hexA.slice(0, 6)}-${hexA.slice(6)}`],
    ["hyphen_pos_30_A", `${hexA.slice(0, 30)}-${hexA.slice(30)}`],
  ];
  for (const [label, variant] of priorFalseCases) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, variant),
      ),
      (err) => err.code === "trigger_source_error",
      `prior false ${label}`,
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      expectedQueryBoundMismatch(false),
      `prior false ${label}`,
    );
  }

  // 4. Opaque, missing-leg, admission, and events edge controls
  for (const [label, leg] of [
    ["exact_B", f5aLegB],
    ["tail_8_4_B", tail8_4(f5aLegB)],
    ["tail_10_2_B", tail10_2(f5aLegB)],
    ["space_padded_B", ` ${f5aLegB} `],
    ["prior_A", f5aLegA],
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) =>
        req.providerCallId === "old-leg"
          ? f5aAdmitReply(req)
          : { sessionId: current, brandId: f5aBrand1, recordingEligible: false },
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, leg),
      ),
      (err) => err.code === "trigger_source_error",
      `missing current leg ${label}`,
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      {
        category: "unknown",
        requestKind: "recording_confirmation_query",
        stage: "session_ready",
        carrierObserved: true,
        admissionState: "unknown",
        sameSessionVerifiable: false,
        sameSession: null,
        previousSessionMatch: null,
        ordinal: 2,
        atMs: 563,
        sinceLastEventMs: 213,
        sinceLastFrameMs: 0,
        sinceCarrierStasisMs: 273,
      },
      `missing current leg ${label}`,
    );
  }

  for (const [label, admittedLeg] of [
    ["space_padded_B", ` ${f5aLegB} `],
    ["tail_10_2_B", tail10_2(f5aLegB)],
  ]) {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: (req) => ({
        sessionId: req.providerCallId === "old-leg" ? previous : current,
        brandId: f5aBrand1,
        carrierLegId: req.providerCallId === "old-leg" ? f5aLegA : admittedLeg,
      }),
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, f5aLegB),
      ),
      (err) => err.code === "trigger_source_error",
      `admitted malformed stays exact opaque: ${label}`,
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      expectedQueryBoundMismatch(false),
      `admitted malformed stays exact opaque: ${label}`,
    );
  }

  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: f5aAdmitReply,
    });
    for (const nonMatch of [tail10_2(f5aLegA), ` ${f5aLegA} `]) {
      assert.equal(
        (await h.post(current, "events", makeControlEventCommand(nonMatch)))
          .statusCode,
        201,
        nonMatch,
      );
    }
    await assert.rejects(
      h.post(current, "events", makeControlEventCommand(tail8_4(f5aLegA))),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assert.equal(s.forwarded, 2);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 1 });
    assert.deepEqual(
      s.voiceApiSource,
      { ...EXPECTED_F5_SESSION_READY_UNKNOWN("events"), ordinal: 4 },
    );
    assertNoF5UuidSecrets(s.voiceApiSource);
  }

  const opaqueAdmitReply = (req) => ({
    sessionId: req.providerCallId === "old-leg" ? previous : current,
    brandId: f5aBrand1,
    carrierLegId:
      req.providerCallId === "old-leg" ? "opaque-leg-a" : "opaque-leg-b",
  });
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: opaqueAdmitReply,
    });
    assert.equal(
      (
        await h.send(
          "recording-confirmation-evidence/query",
          makeRecordingQueryBody(f5aBrand1, "opaque-leg-b"),
        )
      ).statusCode,
      201,
    );
    const s = h.stats();
    assert.equal(s.forwarded, 1);
    assert.equal(s.played, 0);
    assert.equal(s.commands, 0);
    assert.deepEqual(s.foreign, { ari: 0, voiceApi: 0 });
    assert.equal(s.voiceApiSource, undefined);
  }
  {
    const h = await runInterleavedScenario(t, {
      withPrior: true,
      admitReply: opaqueAdmitReply,
    });
    await assert.rejects(
      h.send(
        "recording-confirmation-evidence/query",
        makeRecordingQueryBody(f5aBrand1, "OPAQUE-LEG-B"),
      ),
      (err) => err.code === "trigger_source_error",
    );
    const s = h.stats();
    assertCleanInterleavedRejection(
      s,
      expectedQueryBoundMismatch(false),
      "opaque upper B",
    );
  }
});
