import assert from "node:assert/strict";
import test from "node:test";
import { createApiObserverCore } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  hashOpaqueId,
  scanObjectForDeniedPatterns,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  caseFailureCode,
  workerVoiceApiEnv,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import {
  MEDIA_ATTACH_STAGES,
  createLiveObservationBridge,
} from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import { buildCaseResultsReport } from "../../../tools/voice-d2-live-provider/report-builder.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";

const SHA = "2ae74ce396874c9a9fb5306faddda313fc585a8c";
const SEVEN_CASES = [
  "VA-R03",
  "VA-R05",
  "VA-R06",
  "VA-A02",
  "VA-A04",
  "VA-A05",
  "VA-A01",
];
const EIGHT_CASES = ["VA-R01", ...SEVEN_CASES];
const ARI_ROW = "media_attach_no_ari_refusal_observed";
const ROW_NAMES = [
  "media_attach_stage_inbound_call",
  "media_attach_stage_admission",
  "media_attach_stage_bridge",
  "media_attach_stage_external_media",
  "media_attach_stage_media_websocket",
  ARI_ROW,
];
const DNIS = "synthetic-dnis-001";
const ANI = "0912345678";

const answer = (status, body = {}, sha = SHA) =>
  new Response(JSON.stringify(body), {
    status,
    headers: sha === null ? {} : { "x-drts-candidate-sha": sha },
  });
const admit = (session) => answer(201, { data: { session_id: session } });

/**
 * The run's real loopback core, proxy core and bridge, wired as job-runner.mjs
 * wires them, with no socket. `worker` issues the same requests, in the same
 * order, as stasis-call-controller.ts; the real controller drives the same
 * cores in tests/unit/audit-voice-application-wiring-20261003/
 * voice-api-client.test.ts.
 */
function startRun({ selectedCases = SEVEN_CASES, workerListens = true } = {}) {
  const bridge = createLiveObservationBridge({
    startedAtMs: 0,
    now: () => 1_000,
  });
  const ari = new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2-loopback-credential",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
  ari.on("observation", (row) => bridge.onAriObservation(row));
  if (workerListens) ari.eventListeners.add(() => {});
  let respond = () => answer(500);
  const upstreamPaths = [];
  const proxyRows = [];
  const proxy = createApiObserverCore({
    upstreamBaseUrl: "https://upstream.example.invalid",
    expectedCandidateSha: SHA,
    onRequest: (row) => bridge.onApiRequest(row),
    onObservation: (row) => {
      proxyRows.push(row);
      bridge.onApiObservation(row);
    },
    fetchImpl: async (url) => {
      upstreamPaths.push(url.pathname);
      return respond();
    },
  });
  bridge.onWorkerStarted({ selectedCases });

  const authHeader = `Basic ${Buffer.from("d2user:d2-loopback-credential").toString("base64")}`;
  const ariRequest = (method, path, query, auth = authHeader) =>
    ari.handleAriHttpRequest({ method, path, query, authHeader: auth });
  const worker = {
    ariRequest,
    admission: (channelId, body) =>
      proxy.handleRequest({
        method: "POST",
        url: "/api/callcenter/voice/pbx/admissions",
        body:
          body ??
          JSON.stringify({
            providerAccountId: "drts-d2-trunk",
            dnis: DNIS,
            providerCallId: channelId,
            assertedCallerPhone: ANI,
          }),
      }),
    bridge(channelId, session) {
      ariRequest("POST", `/ari/channels/${channelId}/answer`);
      ariRequest("POST", "/ari/bridges", {
        bridgeId: `bridge-${session}`,
        type: "mixing",
      });
      ariRequest("POST", `/ari/bridges/bridge-${session}/addChannel`, {
        channel: channelId,
      });
    },
    externalMedia: (session) =>
      ariRequest("POST", "/ari/channels/externalMedia", {
        app: "drts-voice-d2",
        data: session,
      }).body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID,
    mediaSocket: (connectionId) =>
      ari.connectMediaSocket(connectionId, { sendText() {} }),
  };

  return {
    ari,
    bridge,
    proxy,
    proxyRows,
    upstreamPaths,
    worker,
    upstream(next) {
      respond = next;
    },
    begin(caseId) {
      bridge.beginCase(caseId);
      proxy.setActiveCase(caseId);
      return ari.triggerSyntheticInboundCall({ dnis: DNIS, ani: ANI })
        .channelId;
    },
    /** job-runner.mjs's catch and finally for a call with no media. */
    timeOut(caseId, channelId) {
      const code = caseFailureCode(new Error("media_ws_timeout"));
      bridge.onCaseFailure({ caseId, code });
      ari.hangupSyntheticCall(channelId);
      proxy.setActiveCase(null);
      bridge.onSessionClosed({ caseId });
      bridge.endCase(caseId);
    },
    report(overrides = {}) {
      const state = bridge.getState();
      return buildCaseResultsReport({
        inputs: { candidate_sha: SHA, cases: selectedCases, dry_run: false },
        evaluatedCases: evaluateAllCases({
          selectedCases,
          dryRun: false,
          provider: "gemini_live",
          events: state.evaluationEvents,
          apiObservations: state.apiObservations,
          mediaAudioSummaries: state.mediaAudioSummaries,
          staticInspection: {
            va_a01: { ok: true },
            va_a02: { ok: true },
            va_a05: { ok: true, default_unverified_branches: [] },
          },
          negativeConfigCheck: { ok: true, ready_status_code: 503 },
          mediaAttachStages: state.mediaAttachStages,
          ...overrides,
        }),
        executed_at: "2026-12-23T00:00:00.000Z",
      });
    },
  };
}

const caseRow = (report, caseId) =>
  report.case_results.find((row) => row.case_id === caseId);
const stageRows = (report, caseId) =>
  caseRow(report, caseId).subchecks.filter((row) =>
    row.name.startsWith("media_attach_"),
  );
const stageRow = (report, caseId, stage) =>
  stageRows(report, caseId).find(
    (row) => row.name === `media_attach_stage_${stage}`,
  );
const observations = (report, caseId) =>
  MEDIA_ATTACH_STAGES.map(
    (stage) => stageRow(report, caseId, stage).observation,
  );

/** `reasonByCase` maps every expected case to its media-not-connected reason. */
function assertStillNotRun(report, reasonByCase) {
  for (const [caseId, reason] of Object.entries(reasonByCase)) {
    assert.equal(caseRow(report, caseId).status, "not_run");
    assert.equal(caseRow(report, caseId).reason, reason);
  }
  assert.equal(report.summary.pass, 0);
  assert.equal(report.summary.fail, 0);
}

for (const [reached, lastStage] of MEDIA_ATTACH_STAGES.slice(0, 4).entries()) {
  test(`all seven cases report how far the call got when it stops after ${lastStage}`, async () => {
    const run = startRun();
    for (const caseId of SEVEN_CASES) {
      const session = `session-${caseId}`;
      run.upstream(() => admit(session));
      const channelId = run.begin(caseId);
      if (reached >= 1) await run.worker.admission(channelId);
      if (reached >= 2) run.worker.bridge(channelId, session);
      if (reached >= 3) run.worker.externalMedia(session);
      run.timeOut(caseId, channelId);
    }
    const report = run.report();
    const reason =
      reached >= 1 ? "admitted_media_not_connected" : "admission_not_sent";
    assertStillNotRun(
      report,
      Object.fromEntries(SEVEN_CASES.map((caseId) => [caseId, reason])),
    );
    for (const caseId of SEVEN_CASES) {
      assert.deepEqual(
        stageRows(report, caseId).map((row) => row.name),
        ROW_NAMES,
      );
      assert.deepEqual(
        stageRows(report, caseId).map((row) => row.passed),
        [true, reached >= 1, reached >= 2, reached >= 3, false, true],
      );
      assert.equal(
        stageRow(report, caseId, "media_websocket").failure_code,
        "media_ws_timeout",
      );
    }
  });
}

test("a call the worker was not listening for is not reported as presented", () => {
  const run = startRun({ workerListens: false });
  run.timeOut("VA-A02", run.begin("VA-A02"));
  const report = run.report();
  assertStillNotRun(report, { "VA-A02": "admission_not_sent" });
  assert.deepEqual(
    observations(report, "VA-A02"),
    Array(5).fill("not_observed"),
  );
});

test("each way admission can fail is reported as itself", async (t) => {
  const failures = [
    [
      "HTTP 404",
      () => answer(404),
      "admission_http_error",
      { outcome: "http_error", status_code: 404 },
    ],
    [
      "HTTP 403",
      () => answer(403, { error: { code: "VOICE_LINE_NOT_BOUND" } }),
      "admission_http_error",
      {
        outcome: "http_error",
        status_code: 403,
        error_code: "VOICE_LINE_NOT_BOUND",
      },
    ],
    [
      "no connection",
      () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.1:443")),
      "admission_upstream_unreachable",
      { outcome: "upstream_unreachable" },
    ],
    [
      "connection lost mid-body",
      () => ({
        arrayBuffer: () => Promise.reject(new Error("terminated")),
      }),
      "admission_upstream_unreachable",
      { outcome: "upstream_unreachable" },
    ],
    [
      "another candidate version",
      () => answer(404, {}, "b".repeat(40)),
      "admission_candidate_version_mismatch",
      { outcome: "candidate_version_mismatch", status_code: 404 },
    ],
    [
      "no version header",
      () => answer(404, {}, null),
      "admission_candidate_version_absent",
      { outcome: "candidate_version_absent", status_code: 404 },
    ],
  ];
  for (const [name, respond, reason, expected] of failures) {
    await t.test(name, async () => {
      const run = startRun({ selectedCases: ["VA-A02"] });
      run.upstream(respond);
      const channelId = run.begin("VA-A02");
      await run.worker.admission(channelId);
      run.timeOut("VA-A02", channelId);
      const report = run.report();
      assertStillNotRun(report, { "VA-A02": reason });
      assert.deepEqual(stageRow(report, "VA-A02", "admission"), {
        name: "media_attach_stage_admission",
        passed: false,
        observation: "observed",
        ...expected,
      });
      assert.equal(
        stageRow(report, "VA-A02", "bridge").observation,
        "not_observed",
      );
    });
  }

  await t.test("still waiting for an answer", async () => {
    const run = startRun({ selectedCases: ["VA-A02"] });
    let release;
    run.upstream(() => new Promise((resolve) => (release = resolve)));
    const channelId = run.begin("VA-A02");
    const pending = run.worker.admission(channelId);
    run.timeOut("VA-A02", channelId);
    const report = run.report();
    assertStillNotRun(report, { "VA-A02": "admission_no_response_observed" });
    assert.equal(
      stageRow(report, "VA-A02", "admission").outcome,
      "no_response_observed",
    );
    release(answer(404));
    await pending;
  });
});

test("a refused ARI request is reported by category, apart from admission", async (t) => {
  const refusals = [
    [
      "unsupported route",
      (run, id) =>
        run.worker.ariRequest("POST", `/ari/channels/${id}/ring`).status,
      404,
      { unauthorized: "not_observed", unsupported_route: "observed" },
    ],
    [
      "wrong credentials",
      (run, id) =>
        run.worker.ariRequest(
          "POST",
          `/ari/channels/${id}/answer`,
          {},
          "Basic d3Jvbmc=",
        ).status,
      401,
      { unauthorized: "observed", unsupported_route: "not_observed" },
    ],
    [
      "unsupported route that names no call",
      (run) => run.worker.ariRequest("POST", "/ari/channels/create").status,
      404,
      { unauthorized: "not_observed", unsupported_route: "unknown" },
    ],
  ];
  for (const [name, refuse, status, expected] of refusals) {
    await t.test(name, async () => {
      const run = startRun({ selectedCases: ["VA-A02"] });
      run.upstream(() => admit("session-1"));
      const channelId = run.begin("VA-A02");
      await run.worker.admission(channelId);
      assert.equal(refuse(run, channelId), status);
      run.timeOut("VA-A02", channelId);
      const report = run.report();
      assertStillNotRun(report, { "VA-A02": "admitted_media_not_connected" });
      assert.equal(stageRow(report, "VA-A02", "admission").outcome, "accepted");
      assert.deepEqual(stageRows(report, "VA-A02").at(-1), {
        name: ARI_ROW,
        passed: false,
        ...expected,
      });
      const { at_ms, resource_id, ...recorded } = run.ari.observations.find(
        (row) => row.kind === "ari_request_refused",
      );
      assert.equal(typeof at_ms, "number");
      assert.ok(resource_id === undefined || resource_id === channelId);
      assert.deepEqual(Object.keys(recorded), ["kind", "category"]);
    });
  }
});

test("an observation that arrives late belongs to the call it names", async () => {
  const run = startRun({ selectedCases: ["VA-A02", "VA-A04"] });
  run.upstream(() => admit("session-first"));
  const first = run.begin("VA-A02");
  run.timeOut("VA-A02", first);

  // Everything below arrives while the second case is the active one.
  const second = run.begin("VA-A04");
  await run.worker.admission(first);
  run.worker.bridge(first, "session-first");
  const connectionId = run.worker.externalMedia("session-first");
  assert.equal(run.bridge.isMediaOfAnotherCase("VA-A04", connectionId), true);
  assert.equal(run.bridge.isMediaOfAnotherCase("VA-A02", connectionId), false);
  run.worker.mediaSocket(connectionId);
  run.worker.ariRequest("POST", `/ari/channels/${first}/ring`);
  run.timeOut("VA-A04", second);

  const report = run.report();
  assertStillNotRun(report, {
    "VA-A02": "admitted_media_not_connected",
    "VA-A04": "admission_not_sent",
  });
  assert.deepEqual(observations(report, "VA-A04"), [
    "observed",
    ...Array(4).fill("not_observed"),
  ]);
  assert.equal(stageRows(report, "VA-A04").at(-1).passed, true);
  assert.deepEqual(observations(report, "VA-A02"), Array(5).fill("observed"));
  assert.deepEqual(
    stageRows(report, "VA-A02").map((row) => row.after_case_end ?? false),
    [false, true, true, true, true, false],
  );
  assert.equal(
    stageRows(report, "VA-A02").at(-1).unsupported_route,
    "observed",
  );
});

test("a response that arrives after its case ended still updates only that case", async () => {
  const run = startRun({ selectedCases: ["VA-A02", "VA-A04"] });
  let release;
  run.upstream(() => new Promise((resolve) => (release = resolve)));
  const first = run.begin("VA-A02");
  const pending = run.worker.admission(first);
  run.timeOut("VA-A02", first);
  const second = run.begin("VA-A04");
  release(answer(403, { error: { code: "VOICE_SCOPE_DENIED" } }));
  await pending;
  run.timeOut("VA-A04", second);
  const report = run.report();
  assertStillNotRun(report, {
    "VA-A02": "admission_http_error",
    "VA-A04": "admission_not_sent",
  });
  assert.equal(
    stageRow(report, "VA-A02", "admission").error_code,
    "VOICE_SCOPE_DENIED",
  );
  assert.equal(
    stageRow(report, "VA-A04", "admission").observation,
    "not_observed",
  );
});

test("an observation that names no known call makes the stage unknown, never observed", async () => {
  const run = startRun({ selectedCases: ["VA-A02", "VA-A04", "VA-A05"] });
  run.upstream(() => admit("session-first"));
  const first = run.begin("VA-A02");
  await run.worker.admission(first);
  run.timeOut("VA-A02", first);
  const second = run.begin("VA-A04");
  run.upstream(() => answer(404));
  await run.worker.admission(second, "not json");
  run.worker.bridge("channel-nobody-placed", "session-nobody-admitted");
  run.worker.mediaSocket(run.worker.externalMedia("session-nobody-admitted"));
  run.timeOut("VA-A04", second);
  const third = run.begin("VA-A05");
  run.timeOut("VA-A05", third);

  const report = run.report();
  assertStillNotRun(report, {
    "VA-A02": "admitted_media_not_connected",
    "VA-A04": "media_not_connected_admission_unknown",
    "VA-A05": "admission_not_sent",
  });
  // Already seen for certain, so an unattributed one adds no doubt.
  assert.deepEqual(observations(report, "VA-A02"), [
    "observed",
    "observed",
    "unknown",
    "unknown",
    "unknown",
  ]);
  assert.deepEqual(observations(report, "VA-A04"), [
    "observed",
    ...Array(4).fill("unknown"),
  ]);
  assert.equal(stageRow(report, "VA-A04", "admission").outcome, undefined);
  // Placed only afterwards, so none of those can have been its own.
  assert.deepEqual(observations(report, "VA-A05"), [
    "observed",
    ...Array(4).fill("not_observed"),
  ]);
});

test("an id claimed by two cases no longer names either", async () => {
  const run = startRun({ selectedCases: ["VA-A02", "VA-A04"] });
  run.upstream(() => admit("session-shared"));
  for (const caseId of ["VA-A02", "VA-A04"]) {
    const channelId = run.begin(caseId);
    await run.worker.admission(channelId);
    if (caseId === "VA-A04") run.worker.externalMedia("session-shared");
    run.timeOut(caseId, channelId);
  }
  const report = run.report();
  for (const caseId of ["VA-A02", "VA-A04"]) {
    assert.equal(
      stageRow(report, caseId, "external_media").observation,
      "unknown",
    );
  }
});

test("stage rows change no status and appear only for a call whose media never connected", async () => {
  const run = startRun({ selectedCases: EIGHT_CASES });
  run.upstream(() => answer(404));
  for (const caseId of SEVEN_CASES) {
    const channelId = run.begin(caseId);
    await run.worker.admission(channelId);
    if (caseId === "VA-A02") {
      run.bridge.onMediaConnected({ caseId, connectionId: "connection-1" });
    }
    run.timeOut(caseId, channelId);
  }
  const fixtureStatus = { "VA-A05": "fixture_unavailable" };
  const withStages = run.report({ fixtureStatus });
  const every = Object.fromEntries(
    MEDIA_ATTACH_STAGES.map((stage) => [stage, { observation: "observed" }]),
  );
  const allObserved = run.report({
    fixtureStatus,
    mediaAttachStages: Object.fromEntries(
      EIGHT_CASES.map((caseId) => [
        caseId,
        { stages: every, admission_outcome: "accepted" },
      ]),
    ),
  });
  const untracked = run.report({ fixtureStatus, mediaAttachStages: undefined });

  // The admission each call got picks its reason, and nothing else.
  const withoutStageRows = (report) => ({
    ...report,
    case_results: report.case_results.map((row) => ({
      ...row,
      reason: undefined,
      subchecks: row.subchecks.filter(
        (check) => !check.name.startsWith("media_attach_"),
      ),
    })),
  });
  assert.deepEqual(withoutStageRows(allObserved), withoutStageRows(withStages));
  assert.deepEqual(withoutStageRows(untracked), withoutStageRows(withStages));
  for (const [report, reason] of [
    [withStages, "admission_http_error"],
    [allObserved, "admitted_media_not_connected"],
    [untracked, "media_not_connected_admission_unknown"],
  ]) {
    assert.deepEqual(
      Object.fromEntries(
        report.case_results.map((row) => [row.case_id, row.reason]),
      ),
      {
        "VA-R01": "provider_protocol_has_no_arguments_delta",
        "VA-R03": reason,
        "VA-R05": reason,
        "VA-R06": reason,
        "VA-A01": reason,
        "VA-A02": "no_hosted_evidence",
        "VA-A04": reason,
        "VA-A05": "fixture_unavailable",
      },
    );
    assert.deepEqual(report.summary, {
      total: 8,
      pass: 0,
      fail: 0,
      not_run: 8,
    });
    for (const row of report.case_results) {
      assert.equal(
        stageRows(report, row.case_id).length,
        row.reason === reason ? 6 : 0,
      );
    }
  }
  assert.deepEqual(observations(untracked, "VA-R03"), Array(5).fill("unknown"));
});

test("the report carries no id, number, path, body or credential", async () => {
  const run = startRun({ selectedCases: ["VA-A02"] });
  run.upstream(() =>
    answer(404, { message: "Cannot POST /callcenter", phone: ANI }),
  );
  const channelId = run.begin("VA-A02");
  await run.worker.admission(channelId);
  run.worker.ariRequest("POST", `/ari/channels/${channelId}/ring`);
  run.timeOut("VA-A02", channelId);
  const report = run.report();
  const text = JSON.stringify(report);
  for (const secret of [
    channelId,
    hashOpaqueId(channelId),
    DNIS,
    ANI,
    "/ari/",
    "callcenter",
    "Cannot POST",
    "d2-loopback-credential",
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.deepEqual(scanObjectForDeniedPatterns(report), {
    ok: true,
    violations: [],
  });
  // The stage record stays out of the public timeline.
  assert.deepEqual(
    run.bridge.getState().timeline.map((event) => event.event_type),
    ["worker_started", "session_closed"],
  );

  // Even a corrupted record cannot put free text into the report.
  const leak = `${ANI} /ari/channels/x`;
  const corrupted = run.report({
    mediaAttachStages: {
      "VA-A02": {
        stages: Object.fromEntries(
          MEDIA_ATTACH_STAGES.map((stage) => [
            stage,
            { observation: leak, after_case_end: leak },
          ]),
        ),
        admission_outcome: leak,
        admission_status_code: leak,
        admission_error_code: leak,
        ari_refusals: { unauthorized: leak, unsupported_route: leak },
        failure_code: leak,
      },
    },
  });
  assert.equal(JSON.stringify(corrupted).includes("/ari/"), false);
  assert.equal(JSON.stringify(corrupted).includes(ANI), false);
  assert.deepEqual(observations(corrupted, "VA-A02"), Array(5).fill("unknown"));
});

test("only admission failures are reported upward, and /api reaches the upstream", async () => {
  const run = startRun({ selectedCases: ["VA-A02"] });
  run.begin("VA-A02");
  const paths = [
    ["POST", "/api/callcenter/voice/sessions/s1/tool-executions"],
    ["GET", "/api/callcenter/voice/sessions/s1"],
    ["POST", "/api/callcenter/voice/pbx/admissions"],
  ];
  for (const respond of [
    () => Promise.reject(new Error("unreachable")),
    () => answer(200, {}, "b".repeat(40)),
  ]) {
    run.upstream(respond);
    run.proxyRows.length = 0;
    run.upstreamPaths.length = 0;
    for (const [method, url] of paths) {
      await run.proxy.handleRequest({ method, url });
    }
    assert.deepEqual(
      run.proxyRows.map((row) => row.kind),
      ["pbx_admission"],
    );
    assert.equal("status_code" in run.proxyRows[0], false);
    assert.deepEqual(
      run.upstreamPaths,
      paths.map(([, url]) => url),
    );
  }
});

test("the worker is pointed at the proxy under /api with the API origin as audience", () => {
  assert.deepEqual(
    workerVoiceApiEnv("http://127.0.0.1:4000", "https://api.example.invalid"),
    {
      VOICE_API_BASE_URL: "http://127.0.0.1:4000/api",
      VOICE_API_WORKLOAD_AUDIENCE: "https://api.example.invalid",
    },
  );
});

test("a failed case keeps a fixed code and nothing of the error", () => {
  assert.equal(
    caseFailureCode(new Error("media_ws_timeout")),
    "media_ws_timeout",
  );
  for (const error of [new Error(`${ANI} leaked`), "text", undefined]) {
    assert.equal(caseFailureCode(error), "post_connect_exception");
  }
});
