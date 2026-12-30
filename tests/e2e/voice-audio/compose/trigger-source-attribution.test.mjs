// Offline regression tests for de-identified Voice API trigger source
// attribution at the createScenarioCall / triggerApi observation boundary.
// Uses observeBookingApi({ inline: true }) with a synthetic 127.0.0.1 fetch
// mock: zero sockets, zero network, zero real SIP, zero passenger data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { discoverOfflineFiles } from "../ci/discovery.mjs";
import { formalReply } from "../scenario/formal-wire.mjs";
import { observeBookingApi } from "./drive-call.mjs";
import {
  createScenarioCall,
  loadScenarioTriggers,
  prepareScenario,
  triggerApi,
} from "./scenario-triggers.mjs";
import {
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

  const send = (path, body = {}) =>
    proxy.forward(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        url: "/api/callcenter/voice/" + path,
      },
      Buffer.from(JSON.stringify(body)),
    );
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
  const files = discoverOfflineFiles([
    ...tracked,
    "tests/e2e/voice-audio/compose/trigger-source-attribution.test.mjs",
  ]);
  assert.ok(
    files.includes(
      "tests/e2e/voice-audio/compose/trigger-source-attribution.test.mjs",
    ),
  );
});
